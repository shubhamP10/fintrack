import {
  deriveKey, seal, unseal, newSalt, fromB64, ITERATIONS, isVault, isDKVault, importDK, sealDK, wrapDK, unwrapDK,
} from './crypto.js';
import * as store from './store.js';
import * as F from './finance.js';
import * as cloud from './cloud.js';
import { CloudError } from './cloud.js';
import { buildIndex, stamp, mergeData, sameData } from './merge.js';
import {
  h, clear, money, money2, compact, monthLabel, dateLabel, setCurrency, toast,
  openForm, confirmBox, download, pickFile, FieldError, EMAIL_RE,
} from './ui.js';
import { cashFlowChart, categoryBars } from './charts.js';
import { analyze, DEFAULT_NEEDS, setFormatter } from './advisor.js';

// ---------------------------------------------------------------------------
// State. The decrypted data, the key and the session live only in memory and are
// dropped on lock.
// mode 'local' = device-only vault; mode 'cloud' = account synced through Supabase.
// ---------------------------------------------------------------------------
const root = document.getElementById('app');
const state = {
  key: null, salt: null, iterations: ITERATIONS, data: null, index: null,
  mode: 'local', acct: null, session: null,
  sync: { status: 'idle', dirty: false, last: 0 },
  view: 'home', sub: 'loans', month: F.monthKey(new Date()),
  filter: { type: 'all', q: '' }, showTable: false,
};
const PIN_RE = /^\d{6}$/;
const USERNAME_RE = /^[a-z][a-z0-9_.]{2,19}$/;
const acctKey = (uid) => `acct:${uid}`;
let saveChain = Promise.resolve();
let idleTimer = null;
let hiddenAt = null;

const TYPES = { income: 'Money in', expense: 'Expense', saving: 'Saving / investment' };
const DEFAULT_CATS = {
  income: ['Salary', 'Bonus', 'Freelance', 'Interest', 'Dividends', 'Rental income', 'Refund', 'Other income'],
  expense: ['Food & dining', 'Groceries', 'Rent', 'Bills & utilities', 'Transport & fuel', 'Shopping', 'Health', 'Entertainment', 'Travel', 'Education', 'Insurance', 'EMI', 'Personal care', 'Gifts & donations', 'Other'],
  saving: ['SIP', 'FD', 'RD', 'Goal', 'PPF / EPF', 'Stocks', 'Other savings'],
};
const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED', 'SGD', 'AUD', 'CAD'];
const MAX_TXNS = 100_000;

function defaultData() {
  return {
    version: 1,
    settings: { currency: 'INR', autoLockMin: 5, savingsTarget: 0, needs: DEFAULT_NEEDS.slice() },
    categories: structuredClone(DEFAULT_CATS),
    transactions: [], recurring: [], loans: [], investments: [], goals: [], budgets: {},
    deleted: {}, su: 0,
  };
}

// Defensive normalisation of decrypted data (also used for imported backups).
const str = (v, max = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
const num = (v, min = 0, max = 1e12) => (Number.isFinite(v) && v >= min && v <= max ? v : null);
const isId = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v);
const isMk = (v) => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const ts = (v) => num(v, 0, 1e14) ?? 0;

// ---- Recurring rules ----
// A rule repeats every `freq` months (1 monthly, 3 quarterly, 6 half-yearly, 12 yearly)
// starting on `start`, optionally until `end`. `last` = date of the last entry added.
const FREQS = [[1, 'Monthly'], [3, 'Quarterly'], [6, 'Half-yearly'], [12, 'Yearly']];
const freqLabel = (f) => (FREQS.find((x) => x[0] === f) || FREQS[0])[1];
const atDay = (mk, day) => `${mk}-${F.pad(Math.min(day, F.daysInMonth(mk)))}`;

// Older versions stored day/from/until/last as months; those fields are also kept up to date
// so a device still running an older version doesn't drop the rule while it updates.
function withCompat(r) {
  return { ...r, day: Number(r.start.slice(8, 10)), from: r.start.slice(0, 7), until: r.end ? r.end.slice(0, 7) : null };
}

function normRule(r) {
  if (!r || !isId(r.id) || !TYPES[r.type] || !num(r.amount, 0.01)) return null;
  let start, end, last;
  if (F.validDate(r.start)) {
    start = r.start;
    end = F.validDate(r.end) ? r.end : null;
    const day = Number(start.slice(8, 10));
    last = F.validDate(r.last) ? r.last : isMk(r.last) ? atDay(r.last, day) : null;
  } else if (Number.isInteger(r.day) && r.day >= 1 && r.day <= 31 && isMk(r.from)) { // older format
    start = atDay(r.from, r.day);
    end = isMk(r.until) ? atDay(r.until, r.day) : null;
    last = isMk(r.last) ? atDay(r.last, r.day) : null;
  } else {
    return null;
  }
  return withCompat({
    id: r.id, name: str(r.name) || 'Recurring', type: r.type, amount: r.amount, category: str(r.category, 40) || 'Other',
    freq: [1, 3, 6, 12].includes(r.freq) ? r.freq : 1, start, end: end && end >= start ? end : null, last, active: r.active !== false,
    link: r.link && ['loan', 'inv', 'goal'].includes(r.link.kind) && isId(r.link.id) ? { kind: r.link.kind, id: r.link.id } : null, u: ts(r.u),
  });
}

const ruleDate = (r, k) => F.nthMonthly(r.start, k * r.freq);

// First due date strictly after `afterISO` (the first ever when afterISO is null).
function nextOccurrence(r, afterISO) {
  if (!afterISO || afterISO < r.start) return r.start;
  let k = Math.max(0, Math.floor(F.monthsDiff(r.start.slice(0, 7), afterISO.slice(0, 7)) / r.freq));
  while (ruleDate(r, k) <= afterISO) k++;
  return ruleDate(r, k);
}

// First due date of a schedule (starting firstISO, every freq months) on or after dateISO.
function firstOnOrAfter(firstISO, dateISO, freq = 1) {
  return nextOccurrence({ start: firstISO, freq }, F.addDays(dateISO, -1));
}

function normalize(d) {
  if (!d || typeof d !== 'object') throw new Error('Invalid data');
  const out = defaultData();
  const st = d.settings || {};
  out.settings.currency = CURRENCIES.includes(st.currency) ? st.currency : 'INR';
  out.settings.autoLockMin = [1, 2, 5, 10, 15, 30].includes(st.autoLockMin) ? st.autoLockMin : 5;
  out.settings.savingsTarget = num(st.savingsTarget) ?? 0;
  out.settings.needs = Array.isArray(st.needs) ? [...new Set(st.needs.map((c) => str(c, 40)).filter(Boolean))].slice(0, 100) : DEFAULT_NEEDS.slice();
  for (const t of Object.keys(DEFAULT_CATS)) {
    const list = Array.isArray(d.categories?.[t]) ? d.categories[t].map((c) => str(c, 40)).filter(Boolean) : [];
    out.categories[t] = list.length ? [...new Set(list)].slice(0, 100) : DEFAULT_CATS[t].slice();
  }
  const arr = (a, max = 5000) => (Array.isArray(a) ? a.slice(0, max) : []);
  out.transactions = arr(d.transactions, MAX_TXNS).filter((t) => t && isId(t.id) && F.validDate(t.date) && TYPES[t.type] && num(t.amount, 0.01))
    .map((t) => ({ id: t.id, date: t.date, type: t.type, amount: t.amount, category: str(t.category, 40) || 'Other', note: str(t.note, 120),
      ruleId: isId(t.ruleId) ? t.ruleId : undefined, goalId: isId(t.goalId) ? t.goalId : undefined, u: ts(t.u) }));
  out.recurring = arr(d.recurring).map(normRule).filter(Boolean);
  out.loans = arr(d.loans).filter((l) => l && isId(l.id) && num(l.principal, 1) && num(l.rate, 0, 100) != null && Number.isInteger(l.tenure) && l.tenure >= 1 && l.tenure <= 600 && F.validDate(l.firstEmi))
    .map((l) => ({ id: l.id, name: str(l.name) || 'Loan', lender: str(l.lender), principal: l.principal, rate: l.rate, tenure: l.tenure, firstEmi: l.firstEmi, ruleId: isId(l.ruleId) ? l.ruleId : null, u: ts(l.u) }));
  out.investments = arr(d.investments).filter((i) => i && isId(i.id) && ['SIP', 'RD', 'FD', 'Other'].includes(i.type) && num(i.amount, 0.01) && F.validDate(i.startDate))
    .map((i) => ({ id: i.id, type: i.type, name: str(i.name) || i.type, amount: i.amount, rate: num(i.rate, 0, 100) ?? 0, startDate: i.startDate,
      tenure: Number.isInteger(i.tenure) && i.tenure >= 1 && i.tenure <= 600 ? i.tenure : null, endDate: F.validDate(i.endDate) ? i.endDate : null,
      comp: [0, 1, 4, 12].includes(i.comp) ? i.comp : 4, currentValue: num(i.currentValue) ?? null, valueAsOf: F.validDate(i.valueAsOf) ? i.valueAsOf : null,
      ruleId: isId(i.ruleId) ? i.ruleId : null, u: ts(i.u) }));
  out.goals = arr(d.goals).filter((g) => g && isId(g.id) && num(g.target, 1))
    .map((g) => ({ id: g.id, name: str(g.name) || 'Goal', target: g.target, targetDate: F.validDate(g.targetDate) ? g.targetDate : null,
      initial: num(g.initial, -1e12, 1e12) ?? 0, ruleId: isId(g.ruleId) ? g.ruleId : null, u: ts(g.u) }));
  if (d.budgets && typeof d.budgets === 'object') {
    for (const [k, v] of Object.entries(d.budgets)) if (out.categories.expense.includes(k) && num(v, 1)) out.budgets[k] = v;
  }
  if (d.deleted && typeof d.deleted === 'object') {
    for (const [k, v] of Object.entries(d.deleted).slice(0, 50000)) if (isId(k) && ts(v)) out.deleted[k] = v;
  }
  out.su = ts(d.su);
  return out;
}

const uid = () => crypto.randomUUID();
const D = () => state.data;

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
function queue(fn) {
  saveChain = saveChain.then(fn).catch((e) => {
    console.error('Storage error', e?.name);
    toast('Could not save — export a backup from Settings.');
  });
  return saveChain;
}

function persist() {
  if (!state.data) return saveChain;
  stamp(state.data, state.index);
  const snapshot = structuredClone(state.data);
  const { key, salt, iterations, mode, acct } = state;
  if (mode === 'cloud') state.sync.dirty = true;
  queue(async () => {
    const v = mode === 'cloud' ? await sealDK(key, snapshot) : await seal(key, salt, iterations, snapshot);
    if (mode === 'cloud') {
      const k = acctKey(acct.uid);
      const rec = (await store.get(k)) || { uid: acct.uid, username: acct.username, version: 0 };
      rec.vault = v;
      rec.dirty = true;
      await store.put(k, rec);
      if (state.acct === acct) state.sync.dirty = true;
    } else {
      await store.put('vault', v);
    }
  });
  if (mode === 'cloud') scheduleSync();
  return saveChain;
}

function commit(mutator) {
  mutator(state.data);
  persist();
  render();
}

// Session tokens are kept only inside the account record, encrypted with the vault key.
function saveSession() {
  const { key, acct, session } = state;
  if (!acct || !session || !key) return saveChain;
  return queue(async () => {
    const k = acctKey(acct.uid);
    const rec = await store.get(k);
    if (!rec) return;
    rec.tok = await sealDK(key, session);
    await store.put(k, rec);
  });
}

const isSession = (s) => !!s && typeof s.access === 'string' && typeof s.refresh === 'string' && Number.isFinite(s.exp) && isId(s.uid);

async function getAccounts() {
  const list = await store.get('accounts');
  return Array.isArray(list)
    ? list.filter((a) => a && isId(a.uid) && typeof a.username === 'string' && USERNAME_RE.test(a.username)).slice(0, 10)
    : [];
}
async function addAccount(acct) {
  const list = (await getAccounts()).filter((a) => a.uid !== acct.uid);
  list.unshift({ uid: acct.uid, username: acct.username });
  await store.put('accounts', list.slice(0, 10));
}
async function removeAccount(uidToRemove) {
  await store.put('accounts', (await getAccounts()).filter((a) => a.uid !== uidToRemove));
  await store.del(acctKey(uidToRemove));
}

// ---------------------------------------------------------------------------
// Cloud sync
// ---------------------------------------------------------------------------
let syncTimer = null;
let syncRun = null;
let syncAgain = false;
let refreshRun = null;
const STATUS_TEXT = {
  idle: '', syncing: '⟳ Syncing…', synced: '☁ Synced', offline: '☁ Offline · saved on device',
  error: '⚠ Sync problem', signedout: '⚠ Sign in again to sync',
};

function setStatus(status) {
  state.sync.status = status;
  if (status === 'synced') state.sync.last = Date.now();
  const el = document.getElementById('sync-status');
  if (el) { el.textContent = STATUS_TEXT[status] || ''; el.className = `sync ${status}`; }
}

function scheduleSync(delay = 1500) {
  if (state.mode !== 'cloud' || !state.key) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => { sync(); }, delay);
}

function sync() {
  if (state.mode !== 'cloud' || !state.key) return Promise.resolve();
  if (syncRun) { syncAgain = true; return syncRun; }
  syncRun = doSync().finally(() => {
    syncRun = null;
    if (syncAgain) { syncAgain = false; scheduleSync(300); }
  });
  return syncRun;
}

async function accessToken() {
  const s = state.session;
  if (!isSession(s)) throw new CloudError('session');
  if (s.exp - 60_000 > Date.now()) return s.access;
  if (!refreshRun) {
    const key = state.key;
    refreshRun = cloud.refresh(s.refresh)
      .then((n) => { if (state.key === key) { state.session = n; saveSession(); } return n; })
      .finally(() => { refreshRun = null; });
  }
  return (await refreshRun).access;
}

async function doSync() {
  const { acct, key } = state;
  const alive = () => state.key === key && state.mode === 'cloud';
  setStatus('syncing');
  try {
    for (let attempt = 0; attempt < 4 && alive(); attempt++) {
      await saveChain;
      const rec = await store.get(acctKey(acct.uid));
      if (!rec?.vault || !alive()) return;
      const token = await accessToken();
      const row = await cloud.getVault(token, acct.uid);
      if (!alive()) return;
      let res;
      if (!row) {
        res = await cloud.insertVault(token, acct.uid, rec.vault).catch((e) => { if (e.kind === 'conflict') return null; throw e; });
      } else if (row.version !== rec.version) {
        await reconcile(row);
        continue; // merged changes (if any) are pushed on the next pass
      } else if (rec.dirty) {
        res = await cloud.updateVault(token, acct.uid, rec.vault, rec.version);
      } else {
        break;
      }
      if (!res) continue; // another device saved first: pull and merge, then retry
      await finishPush(rec.vault.ct, res.version);
      if (!state.sync.dirty) break;
    }
    if (alive()) setStatus(state.sync.dirty ? 'syncing' : 'synced');
  } catch (e) {
    if (!alive() || e.kind === 'locked') return;
    if (e.kind === 'offline') setStatus('offline');
    else if (e.kind === 'session') setStatus('signedout');
    else { console.error('Sync failed', e.kind || e?.name); setStatus('error'); }
  }
}

function finishPush(sentCt, version) {
  const { acct } = state;
  return queue(async () => {
    const k = acctKey(acct.uid);
    const rec = await store.get(k);
    if (!rec) return;
    rec.version = version;
    if (rec.vault?.ct === sentCt) rec.dirty = false;
    await store.put(k, rec);
    if (state.acct === acct) state.sync.dirty = !!rec.dirty;
  });
}

// Brings in a newer server copy, merging it with unsynced local edits.
async function reconcile(row) {
  if (!isDKVault(row.vault)) throw new CloudError('server');
  const key = state.key;
  const remote = normalize(await unseal(key, row.vault));
  if (state.key !== key) throw new CloudError('locked');
  // Synchronous from here, so no local edit can slip in between merging and applying.
  const localDirty = state.sync.dirty;
  const merged = localDirty ? mergeData(state.data, remote) : remote;
  const dirty = localDirty && !sameData(merged, remote);
  state.data = merged;
  state.index = buildIndex(merged);
  state.sync.dirty = dirty;
  setCurrency(merged.settings.currency);
  const { acct } = state;
  const snapshot = structuredClone(merged);
  const done = queue(async () => {
    const k = acctKey(acct.uid);
    const rec = await store.get(k);
    rec.vault = dirty ? await sealDK(key, snapshot) : row.vault;
    rec.version = row.version;
    rec.dirty = dirty;
    await store.put(k, rec);
  });
  runRecurring();
  if (!document.querySelector('dialog[open]')) render();
  await done;
}

const waitText = (s) => (!Number.isFinite(s) ? 'a while' : s >= 3600 ? `${Math.ceil(s / 3600)} h` : s >= 60 ? `${Math.ceil(s / 60)} min` : `${s}s`);

function cloudMessage(e) {
  switch (e?.kind) {
    case 'offline': return 'No connection. You need internet for this.';
    case 'invalid': return 'Wrong user ID or PIN.';
    case 'locked': return `Too many wrong PINs. Try again in ${waitText(e.wait)}, or use "Forgot PIN?".`;
    case 'taken': return 'That user ID is already taken. Try another one.';
    case 'email_taken': return 'That email is already used by another account.';
    case 'closed': return 'New sign-ups are closed for this app. Ask the person who shared it.';
    case 'bad_code': return 'That code is wrong or has expired.';
    case 'too_many_codes': return 'Too many wrong codes. Request a new code.';
    case 'bad_username': return 'User ID: 3–20 characters, starting with a letter; letters, numbers, _ and . only.';
    case 'bad_pin': return 'The PIN must be exactly 6 digits.';
    case 'bad_email': return 'Enter a valid email address.';
    case 'rate': return 'Too many attempts. Please wait a few minutes and try again.';
    case 'session': return 'Your session has expired. Unlock again.';
    case 'decrypt': return 'Your data could not be decrypted.';
    case 'server_config': return 'The account service is not set up yet.';
    default: console.error('Cloud error', e?.kind || e?.name); return 'Something went wrong. Please try again.';
  }
}

// Loads the account's data after register / login / recovery. Prefers the copy on this
// device (it may hold unsynced edits; same data key), otherwise fetches the server copy.
// localData (device-only data being moved into the account) is merged in.
async function resume(access, localData = null) {
  const key = await importDK(access.dk);
  const uid = access.session.uid;
  const acct = { uid, username: access.username };
  const base = { acct, key, raw: access.dk, session: access.session };
  const local = localData ? normalize(structuredClone(localData)) : null;
  const rec = await store.get(acctKey(uid));
  if (rec && isDKVault(rec.vault)) {
    try {
      const mine = normalize(await unseal(key, rec.vault));
      const data = local ? mergeData(local, mine) : mine;
      return { ...base, data, version: rec.version || 0, dirty: !!rec.dirty || (!!local && !sameData(data, mine)) };
    } catch { /* unreadable local copy: use the server copy */ }
  }
  const row = await cloud.getVault(access.session.access, uid);
  if (!row) return { ...base, data: local || defaultData(), version: 0, dirty: true };
  if (!isDKVault(row.vault)) throw new CloudError('decrypt');
  let remote;
  try { remote = normalize(await unseal(key, row.vault)); } catch { throw new CloudError('decrypt'); }
  const data = local ? mergeData(local, remote) : remote;
  const dirty = !!local && !sameData(data, remote);
  return { ...base, data, version: row.version, dirty, serverVault: dirty ? null : row.vault };
}

// Saves the account on this device (data key wrapped with the PIN) and opens it.
async function enterCloud(r, pin) {
  const vault = r.serverVault || await sealDK(r.key, r.data);
  const tok = await sealDK(r.key, r.session);
  const wrap = await wrapDK(pin, r.raw);
  await store.put(acctKey(r.acct.uid), { uid: r.acct.uid, username: r.acct.username, vault, version: r.version, dirty: r.dirty, tok, wrap });
  await addAccount(r.acct);
  await store.del('lock');
  Object.assign(state, { key: r.key, dkRaw: r.raw, salt: null, iterations: ITERATIONS, data: r.data, mode: 'cloud', acct: r.acct, session: r.session });
  state.sync = { status: 'idle', dirty: r.dirty, last: 0 };
  navigator.storage?.persist?.().catch(() => {});
  startSession();
  sync();
}

// ---------------------------------------------------------------------------
// Start, lock and unlock
// ---------------------------------------------------------------------------
async function boot() {
  if (!window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
    clear(root).append(h('div', { class: 'lock' }, h('h1', null, 'FinTrack'),
      h('p', null, 'This browser cannot run FinTrack securely. Open it over HTTPS (or localhost) in an up-to-date browser.')));
    return;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  renderStart();
}

async function renderStart(chooser = false) {
  const accounts = cloud.enabled ? await getAccounts() : [];
  const hasLocal = isVault(await store.get('vault'));
  if (!cloud.enabled) return hasLocal ? renderUnlock() : renderSetup();
  if (!chooser && accounts.length + (hasLocal ? 1 : 0) === 1) return accounts.length ? renderUnlockCloud(accounts[0]) : renderUnlock();
  renderWelcome(accounts, hasLocal);
}

function lockShell(...kids) {
  clear(root).append(h('div', { class: 'lock' },
    h('div', { class: 'lock-logo', 'aria-hidden': 'true' }, '₹'),
    h('h1', null, 'FinTrack'),
    ...kids));
}

function renderWelcome(accounts, hasLocal) {
  const existing = [
    ...accounts.map((a) => h('button', { type: 'button', class: 'btn wide account-btn', onclick: () => renderUnlockCloud(a) },
      h('span', { 'aria-hidden': 'true' }, '👤'), h('span', null, a.username))),
    hasLocal ? h('button', { type: 'button', class: 'btn wide account-btn', onclick: () => renderUnlock() },
      h('span', { 'aria-hidden': 'true' }, '📱'), h('span', null, 'This device only (no account)')) : null,
  ].filter(Boolean);
  lockShell(
    existing.length
      ? [h('h2', null, 'Who is using FinTrack?'), h('div', { class: 'stack' }, existing), h('p', { class: 'muted small' }, 'Or:')]
      : h('p', { class: 'muted' }, 'Track income, expenses, EMIs, SIPs, FDs and goals. Sign in with a user ID and a 6-digit PIN on any device.'),
    h('div', { class: 'stack' },
      h('button', { type: 'button', class: existing.length ? 'btn wide' : 'btn primary wide', onclick: () => renderAuth('signup') }, 'Create an account'),
      h('button', { type: 'button', class: 'btn wide', onclick: () => renderAuth('signin') }, 'Sign in'),
      hasLocal ? null : h('button', { type: 'button', class: 'link-btn', onclick: () => renderSetup() }, 'Use without an account (this device only)')));
}

const pinInput = (id, autocomplete = 'off') => h('input', {
  type: 'password', id, inputmode: 'numeric', pattern: '[0-9]{6}', maxlength: 6, autocomplete, required: true, class: 'pin',
});
const field = (id, label, input, hint) => h('label', { class: 'field', for: id }, h('span', { class: 'field-label' }, label), input, hint ? h('span', { class: 'hint' }, hint) : null);

// Shared client-side checks (the server checks again).
function checkUsername(v) {
  const u = v.trim().toLowerCase();
  if (!USERNAME_RE.test(u)) throw new CloudError('bad_username');
  return u;
}
function checkPin(v) {
  if (!PIN_RE.test(v)) throw new CloudError('bad_pin');
  return v;
}
function checkEmail(v) {
  const e = v.trim().toLowerCase();
  if (e.length > 254 || !EMAIL_RE.test(e)) throw new CloudError('bad_email');
  return e;
}

function renderAuth(kind, prefill = '') {
  const signup = kind === 'signup';
  const user = h('input', { type: 'text', id: 'uid', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', maxlength: 20, required: true, value: prefill });
  const mail = signup ? h('input', { type: 'email', id: 'em', autocomplete: 'email', maxlength: 254, required: true }) : null;
  const mail2 = signup ? h('input', { type: 'email', id: 'em2', autocomplete: 'off', maxlength: 254, required: true }) : null;
  const p1 = pinInput('pin1', signup ? 'new-password' : 'current-password');
  const p2 = signup ? pinInput('pin2', 'new-password') : null;
  const err = h('p', { class: 'form-error', role: 'alert' });
  const label = signup ? 'Create account' : 'Sign in';
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, label);
  const form = h('form', { class: 'form', novalidate: true },
    field('uid', 'User ID', user, signup ? '3–20 characters: letters, numbers, _ or . — this is what you sign in with.' : null),
    signup ? field('em', 'Email (for recovering a forgotten PIN)', mail, 'Not used for signing in. Make sure it is right — it is the only way back in if you forget your PIN.') : null,
    signup ? field('em2', 'Confirm email', mail2) : null,
    field('pin1', signup ? 'Choose a 6-digit PIN' : '6-digit PIN', p1, signup ? 'Avoid easy ones like 123456 or your birth year.' : null),
    signup ? field('pin2', 'Confirm PIN', p2) : null,
    err, btn,
    signup ? null : h('button', { type: 'button', class: 'link-btn', onclick: () => renderRecover(user.value.trim().toLowerCase()) }, 'Forgot PIN?'),
    h('button', { type: 'button', class: 'link-btn', onclick: () => renderStart(true) }, '← Back'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    let u, em, pin;
    try {
      u = checkUsername(user.value);
      if (signup) {
        em = checkEmail(mail.value);
        if (em !== mail2.value.trim().toLowerCase()) { err.textContent = 'The two emails do not match.'; return; }
      }
      pin = checkPin(p1.value);
      if (signup && pin !== p2.value) { err.textContent = 'The two PINs do not match.'; return; }
      if (signup && WEAK_PINS.has(pin)) { err.textContent = 'That PIN is too easy to guess. Choose another.'; return; }
    } catch (ex) { err.textContent = cloudMessage(ex); return; }
    btn.disabled = true; btn.textContent = 'Please wait…';
    try {
      const access = signup ? await cloud.register(u, em, pin) : await cloud.login(u, pin);
      await enterCloud(await resume(access), pin);
    } catch (ex) {
      err.textContent = cloudMessage(ex);
      btn.disabled = false; btn.textContent = label;
    }
  });
  lockShell(h('h2', null, label), form);
  (prefill ? p1 : user).focus();
}

const WEAK_PINS = new Set(['000000', '111111', '222222', '333333', '444444', '555555', '666666', '777777', '888888', '999999',
  '123456', '654321', '123123', '112233', '121212', '696969', '012345', '987654', '123321', '000001']);

// Forgot PIN: user ID + registered email -> emailed code -> new PIN.
function renderRecover(prefill = '') {
  const user = h('input', { type: 'text', id: 'ruid', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', maxlength: 20, required: true, value: prefill });
  const mail = h('input', { type: 'email', id: 'rem', autocomplete: 'email', maxlength: 254, required: true });
  const err = h('p', { class: 'form-error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Email me a code');
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'muted' }, 'Enter your user ID and the email you signed up with. We will email you a code to set a new PIN.'),
    field('ruid', 'User ID', user), field('rem', 'Email', mail), err, btn,
    h('button', { type: 'button', class: 'link-btn', onclick: () => renderStart(true) }, '← Back'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    let u, em;
    try { u = checkUsername(user.value); em = checkEmail(mail.value); } catch (ex) { err.textContent = cloudMessage(ex); return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    try {
      await cloud.recoverStart(u, em);
      renderRecoverCode(u, em);
    } catch (ex) {
      err.textContent = cloudMessage(ex);
      btn.disabled = false; btn.textContent = 'Email me a code';
    }
  });
  lockShell(h('h2', null, 'Forgot PIN'), form);
  (prefill ? mail : user).focus();
}

function renderRecoverCode(u, em) {
  const code = h('input', { type: 'text', id: 'rcode', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 10, required: true, class: 'pin' });
  const p1 = pinInput('rpin1', 'new-password');
  const p2 = pinInput('rpin2', 'new-password');
  const err = h('p', { class: 'form-error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Set new PIN');
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'muted' }, 'If the user ID and email match an account, a code is on its way. Check your inbox (and spam). It expires in about an hour.'),
    field('rcode', 'Code from the email', code), field('rpin1', 'New 6-digit PIN', p1), field('rpin2', 'Confirm new PIN', p2), err, btn,
    h('button', { type: 'button', class: 'link-btn', onclick: () => renderRecover(u) }, 'Send a new code'),
    h('button', { type: 'button', class: 'link-btn', onclick: () => renderStart(true) }, 'Cancel'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const c = code.value.trim();
    if (!/^\d{6,10}$/.test(c)) { err.textContent = 'Enter the code from the email.'; return; }
    if (!PIN_RE.test(p1.value)) { err.textContent = cloudMessage({ kind: 'bad_pin' }); return; }
    if (p1.value !== p2.value) { err.textContent = 'The two PINs do not match.'; return; }
    if (WEAK_PINS.has(p1.value)) { err.textContent = 'That PIN is too easy to guess. Choose another.'; return; }
    btn.disabled = true; btn.textContent = 'Please wait…';
    try {
      const access = await cloud.recoverFinish(u, em, c, p1.value);
      await enterCloud(await resume(access), p1.value);
      toast('New PIN set. Use it on all your devices.');
    } catch (ex) {
      err.textContent = cloudMessage(ex);
      btn.disabled = false; btn.textContent = 'Set new PIN';
    }
  });
  lockShell(h('h2', null, 'Enter code'), form);
  code.focus();
}

function renderSetup() {
  const p1 = h('input', { type: 'password', autocomplete: 'new-password', maxlength: 128, required: true, id: 'p1' });
  const p2 = h('input', { type: 'password', autocomplete: 'new-password', maxlength: 128, required: true, id: 'p2' });
  const err = h('p', { class: 'form-error', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Create passcode');
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'muted' }, 'Your data is encrypted on this device with a passcode. There is no account and no server, and nobody can reset the passcode for you — so keep it safe and export backups.'),
    h('label', { class: 'field', for: 'p1' }, h('span', { class: 'field-label' }, 'New passcode (at least 6 characters)'), p1),
    h('label', { class: 'field', for: 'p2' }, h('span', { class: 'field-label' }, 'Confirm passcode'), p2),
    err, btn,
    cloud.enabled ? h('button', { type: 'button', class: 'link-btn', onclick: () => renderStart(true) }, '← Back') : null);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (p1.value.length < 6 || p1.value.length > 128) { err.textContent = 'Use 6–128 characters.'; return; }
    if (p1.value !== p2.value) { err.textContent = 'The passcodes do not match.'; return; }
    btn.disabled = true; btn.textContent = 'Securing…';
    try {
      state.salt = newSalt();
      state.iterations = ITERATIONS;
      state.key = await deriveKey(p1.value, state.salt, ITERATIONS);
      state.data = defaultData();
      state.mode = 'local';
      state.acct = null;
      state.index = buildIndex(state.data);
      await persist();
      navigator.storage?.persist?.().catch(() => {});
      startSession();
    } catch (ex) {
      console.error(ex?.name);
      err.textContent = 'Could not set up encryption on this browser.';
      btn.disabled = false; btn.textContent = 'Create passcode';
    }
  });
  lockShell(h('h2', null, 'Device-only setup'), form);
  p1.focus();
}

async function checkLockout() {
  const info = (await store.get('lock')) || { fails: 0, until: 0 };
  return { info, wait: Math.ceil((info.until - Date.now()) / 1000) };
}

// Escalating delay after 5 failures slows down guessing on a shared device.
async function registerFail(info, word) {
  const fails = (info.fails || 0) + 1;
  const until = fails >= 5 ? Date.now() + Math.min(3600, 30 * 2 ** (fails - 5)) * 1000 : 0;
  await store.put('lock', { fails, until });
  return fails >= 5 ? `Wrong ${word}. Locked for ${Math.round((until - Date.now()) / 1000)}s.` : `Wrong ${word}.`;
}

function renderUnlock(message) {
  const pw = h('input', { type: 'password', autocomplete: 'current-password', maxlength: 128, id: 'pw', required: true });
  const err = h('p', { class: 'form-error', role: 'alert' }, message || '');
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Unlock');
  const form = h('form', { class: 'form', novalidate: true },
    cloud.enabled ? h('p', { class: 'acct-line' }, '📱 This device only') : null,
    h('label', { class: 'field', for: 'pw' }, h('span', { class: 'field-label' }, 'Passcode'), pw), err, btn,
    cloud.enabled ? h('button', { type: 'button', class: 'link-btn', onclick: () => renderStart(true) }, 'Switch account') : null,
    h('button', { type: 'button', class: 'link-btn', onclick: forgotPasscode }, 'Forgot passcode?'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const { info, wait } = await checkLockout();
    if (wait > 0) { err.textContent = `Too many attempts. Try again in ${wait}s.`; return; }
    btn.disabled = true; btn.textContent = 'Unlocking…';
    try {
      const vault = await store.get('vault');
      const salt = fromB64(vault.salt);
      const key = await deriveKey(pw.value, salt, vault.iterations);
      const data = normalize(await unseal(key, vault));
      await store.del('lock');
      Object.assign(state, { key, salt, iterations: vault.iterations, data, mode: 'local', acct: null, session: null });
      startSession();
    } catch {
      err.textContent = await registerFail(info, 'passcode');
      btn.disabled = false; btn.textContent = 'Unlock';
      pw.select();
    }
  });
  lockShell(form);
  pw.focus();
}

// Online: the server checks the PIN (with lockout) and returns the data key.
// Offline: the PIN unwraps the data key stored on this device.
async function unlockCloud(acct, pin) {
  if (navigator.onLine !== false) {
    try {
      return await resume(await cloud.login(acct.username, pin));
    } catch (e) {
      if (e.kind !== 'offline' && e.kind !== 'server') throw e; // wrong PIN / locked: tell the user
    }
  }
  const rec = await store.get(acctKey(acct.uid));
  if (!rec?.wrap || !isVault(rec.wrap) || !isDKVault(rec.vault)) throw new CloudError('offline');
  let raw;
  try { raw = await unwrapDK(pin, rec.wrap); } catch { return null; }
  const key = await importDK(raw);
  const data = normalize(await unseal(key, rec.vault));
  let session = null;
  if (rec.tok && isDKVault(rec.tok)) { try { session = await unseal(key, rec.tok); } catch { session = null; } }
  return { offline: true, acct, key, raw, data, session: isSession(session) ? session : null, version: rec.version || 0, dirty: !!rec.dirty };
}

function renderUnlockCloud(acct, message) {
  const pin = pinInput('pw', 'current-password');
  const err = h('p', { class: 'form-error', role: 'alert' }, message || '');
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Unlock');
  const form = h('form', { class: 'form', novalidate: true },
    h('p', { class: 'acct-line' }, '👤 ', acct.username),
    h('input', { type: 'text', value: acct.username, autocomplete: 'username', hidden: true, 'aria-hidden': 'true', tabindex: -1 }),
    field('pw', '6-digit PIN', pin), err, btn,
    h('button', { type: 'button', class: 'link-btn', onclick: () => renderRecover(acct.username) }, 'Forgot PIN?'),
    h('button', { type: 'button', class: 'link-btn', onclick: () => renderStart(true) }, 'Use another account'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    if (!PIN_RE.test(pin.value)) { err.textContent = cloudMessage({ kind: 'bad_pin' }); return; }
    const { info, wait } = await checkLockout();
    if (wait > 0) { err.textContent = `Too many attempts. Try again in ${wait}s.`; return; }
    btn.disabled = true; btn.textContent = 'Unlocking…';
    try {
      const r = await unlockCloud(acct, pin.value);
      if (!r) { // wrong PIN while offline
        err.textContent = await registerFail(info, 'PIN');
        btn.disabled = false; btn.textContent = 'Unlock';
        pin.select();
        return;
      }
      if (!r.offline) { await enterCloud(r, pin.value); return; }
      await store.del('lock');
      Object.assign(state, { key: r.key, dkRaw: r.raw, salt: null, data: r.data, mode: 'cloud', acct, session: r.session });
      state.sync = { status: 'idle', dirty: r.dirty, last: 0 };
      startSession();
      setStatus('offline');
    } catch (ex) {
      err.textContent = ex.kind === 'offline' ? 'No connection, and this account has not been opened on this device before.' : cloudMessage(ex);
      btn.disabled = false; btn.textContent = 'Unlock';
      pin.select();
    }
  });
  lockShell(form);
  pin.focus();
}

async function forgotPasscode() {
  const ok = await confirmBox('Without the passcode the data on this device cannot be decrypted. You can erase the device-only data and start again, then restore an older backup if you know its passcode.',
    { title: 'Reset device-only data?', okLabel: 'Erase device-only data', danger: true, requireText: 'ERASE' });
  if (!ok) return;
  await store.del('vault');
  await store.del('lock');
  renderStart(true);
}

function lock(reason) {
  const { mode, acct } = state;
  Object.assign(state, { key: null, dkRaw: null, data: null, salt: null, index: null, session: null });
  state.sync = { status: 'idle', dirty: false, last: 0 };
  clearTimeout(idleTimer);
  clearTimeout(syncTimer);
  document.querySelectorAll('dialog').forEach((d) => d.close());
  if (mode === 'cloud' && acct) renderUnlockCloud(acct, reason);
  else renderUnlock(reason);
}

function resetIdle() {
  clearTimeout(idleTimer);
  if (!state.data) return;
  idleTimer = setTimeout(() => lock('Locked after inactivity.'), state.data.settings.autoLockMin * 60_000);
}

['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => addEventListener(ev, resetIdle, { passive: true }));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (state.data && hiddenAt && Date.now() - hiddenAt > state.data.settings.autoLockMin * 60_000) lock('Locked while away.');
  else scheduleSync(300);
  hiddenAt = null;
});
addEventListener('online', () => scheduleSync(300));
addEventListener('offline', () => { if (state.mode === 'cloud' && state.key) setStatus('offline'); });
setInterval(() => { if (state.mode === 'cloud' && state.key && !document.hidden) sync(); }, 5 * 60_000);

let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.data && state.view === 'reports' && !document.querySelector('dialog[open]')) render(); }, 200);
});

function startSession() {
  state.view = 'home'; // each unlock (possibly a different person) starts on the overview
  state.index = buildIndex(D());
  setCurrency(D().settings.currency);
  runRecurring();
  resetIdle();
  render();
}

// ---------------------------------------------------------------------------
// Domain logic
// ---------------------------------------------------------------------------
// Same rule + same month always gives the same id, so two devices generating the
// entry while offline end up with one entry after syncing, not two.
const autoId = (ruleId, mk) => `${ruleId.slice(0, 28)}${Number(mk.replace('-', '')).toString(16).padStart(8, '0')}`;

function txnFromRule(r, date) {
  return { id: autoId(r.id, date.slice(0, 7)), date, type: r.type, amount: r.amount, category: r.category, note: r.name, ruleId: r.id,
    goalId: r.link?.kind === 'goal' ? r.link.id : undefined };
}

// Adds any recurring entries that have fallen due since they last ran.
function runRecurring() {
  const today = F.todayISO();
  let added = 0;
  let advanced = false;
  const existing = new Set(D().transactions.map((t) => t.id));
  for (const r of D().recurring) {
    if (!r.active) continue;
    let due = nextOccurrence(r, r.last);
    for (let guard = 0; guard < 600 && due <= today && (!r.end || due <= r.end); guard++) {
      const t = txnFromRule(r, due);
      // Skip if another device already added it, or the user deleted it.
      if (!existing.has(t.id) && !D().deleted[t.id]) { D().transactions.push(t); existing.add(t.id); added++; }
      r.last = due;
      advanced = true;
      due = nextOccurrence(r, due);
    }
  }
  if (advanced && !added) persist();
  if (added) {
    persist();
    toast(`${added} recurring ${added > 1 ? 'entries' : 'entry'} added`);
  }
  return added;
}

function monthTotals(mk) {
  const t = { income: 0, expense: 0, saving: 0, byCat: {} };
  for (const x of D().transactions) {
    if (!x.date.startsWith(mk)) continue;
    t[x.type] += x.amount;
    if (x.type === 'expense') t.byCat[x.category] = (t.byCat[x.category] || 0) + x.amount;
  }
  return t;
}

function goalSaved(g) {
  return D().transactions.reduce((s, t) => (t.goalId === g.id && t.type === 'saving' ? s + t.amount : s), g.initial || 0);
}

function nextRuleDate(r, today) {
  let d = nextOccurrence(r, r.last);
  for (let guard = 0; guard < 600 && d < today; guard++) d = nextOccurrence(r, d);
  return r.end && d > r.end ? null : d;
}

function upcoming(days = 30) {
  const today = F.todayISO();
  const end = F.addDays(today, days);
  const items = [];
  for (const r of D().recurring) {
    if (!r.active) continue;
    const d = nextRuleDate(r, today);
    if (d && d <= end) items.push({ date: d, name: r.name, amount: r.amount, type: r.type });
  }
  for (const inv of D().investments) {
    if (inv.type !== 'FD' && !(inv.type === 'RD' && inv.tenure)) continue;
    const sm = F.investmentSummary(inv, today);
    if (sm.maturityDate >= today && sm.maturityDate <= end) items.push({ date: sm.maturityDate, name: `${inv.name} matures`, amount: sm.maturityValue, type: 'maturity' });
  }
  return items.sort((a, b) => a.date.localeCompare(b.date));
}

function snapshot() {
  const today = F.todayISO();
  let invested = 0, invValue = 0, loanOut = 0, emiTotal = 0, goalsSaved = 0;
  for (const i of D().investments) { const sm = F.investmentSummary(i, today); invested += sm.invested; invValue += sm.current; }
  for (const l of D().loans) { const sm = F.loanSummary(l, today); loanOut += sm.outstanding; if (sm.left > 0) emiTotal += sm.emi; }
  for (const g of D().goals) goalsSaved += goalSaved(g);
  return { invested, invValue, loanOut, emiTotal, goalsSaved, netWorth: invValue + goalsSaved - loanOut };
}

// Recurring rule linked to a loan / investment / goal. Creates, updates or removes it.
function syncRule(d, owner, kind, spec) {
  let rule = owner.ruleId ? d.recurring.find((r) => r.id === owner.ruleId) : null;
  if (!spec) {
    if (rule) d.recurring = d.recurring.filter((r) => r !== rule);
    owner.ruleId = null;
    return;
  }
  if (!rule) {
    rule = { id: uid(), last: null, active: true, link: { kind, id: owner.id } };
    d.recurring.push(rule);
    owner.ruleId = rule.id;
  }
  Object.assign(rule, withCompat({ freq: 1, ...spec }));
}

// Start date for auto-entries of a monthly schedule beginning firstISO: the first due date in
// `fromMonth` or later, or — when no month is given — the next one due from today.
function autoStart(firstISO, fromMonth) {
  return firstOnOrAfter(firstISO, fromMonth ? `${fromMonth}-01` : F.todayISO());
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------
function txnForm(txn, preset = {}) {
  const goals = D().goals;
  openForm({
    title: txn ? 'Edit entry' : 'Add entry',
    values: txn || { type: 'expense', date: F.todayISO(), ...preset },
    fields: [
      { name: 'type', label: 'Type', type: 'select', options: Object.entries(TYPES) },
      { name: 'amount', label: 'Amount', type: 'money', placeholder: '0' },
      { name: 'category', label: 'Category', type: 'select', options: (v) => D().categories[v.type] || [] },
      { name: 'goalId', label: 'Towards goal', type: 'select', required: false, options: [['', 'None'], ...goals.map((g) => [g.id, g.name])],
        showIf: (v) => v.type === 'saving' && goals.length > 0 },
      { name: 'date', label: 'Date', type: 'date' },
      { name: 'note', label: 'Note', type: 'text', required: false, max: 120 },
    ],
    onSubmit: (v) => commit((d) => {
      const rec = { type: v.type, amount: v.amount, category: v.category, date: v.date, note: v.note || '',
        goalId: v.type === 'saving' && isId(v.goalId) ? v.goalId : undefined };
      if (txn) Object.assign(d.transactions.find((t) => t.id === txn.id), rec);
      else {
        if (d.transactions.length >= MAX_TXNS) throw new FieldError('Entry limit reached. Export and clear older data.');
        d.transactions.push({ id: uid(), ...rec });
      }
    }),
    onDelete: txn ? async () => {
      if (!(await confirmBox('Delete this entry?', { okLabel: 'Delete', danger: true }))) return false;
      commit((d) => { d.transactions = d.transactions.filter((t) => t.id !== txn.id); });
      return true;
    } : null,
  });
}

function loanForm(loan) {
  const today = F.todayISO();
  openForm({
    title: loan ? 'Edit loan' : 'Add loan',
    intro: 'The EMI is worked out for you and added as a monthly expense automatically.',
    values: loan ? { ...loan, auto: !!loan.ruleId, from: D().recurring.find((r) => r.id === loan.ruleId)?.start?.slice(0, 7) } : { firstEmi: today, auto: true },
    fields: [
      { name: 'name', label: 'Loan name', type: 'text', placeholder: 'Home loan' },
      { name: 'lender', label: 'Lender', type: 'text', required: false },
      { name: 'principal', label: 'Loan amount', type: 'money', min: 1 },
      { name: 'rate', label: 'Interest rate (% per year)', type: 'percent' },
      { name: 'tenure', label: 'Tenure (months)', type: 'int', min: 1, max: 600 },
      { name: 'firstEmi', label: 'First EMI date', type: 'date', hint: 'EMIs paid so far are counted from this date.' },
      { name: 'auto', label: 'Add the EMI as an expense every month', type: 'checkbox' },
      { name: 'from', label: 'Start adding from month', type: 'month', required: false, showIf: (v) => v.auto,
        hint: 'Leave empty to start with the next EMI due.' },
    ],
    onSubmit: (v) => commit((d) => {
      let l = loan ? d.loans.find((x) => x.id === loan.id) : null;
      if (!l) { l = { id: uid(), ruleId: null }; d.loans.push(l); }
      Object.assign(l, { name: v.name, lender: v.lender || '', principal: v.principal, rate: v.rate, tenure: v.tenure, firstEmi: v.firstEmi });
      const sm = F.loanSummary(l);
      syncRule(d, l, 'loan', v.auto ? { name: `EMI · ${v.name}`, type: 'expense', category: d.categories.expense.includes('EMI') ? 'EMI' : d.categories.expense[0],
        amount: Math.round(sm.emi), freq: 1, start: autoStart(v.firstEmi, v.from), end: sm.endDate } : null);
      runRecurring();
    }),
    onDelete: loan ? async () => {
      if (!(await confirmBox('Delete this loan? Past EMI entries stay in your transactions.', { okLabel: 'Delete', danger: true }))) return false;
      commit((d) => { const l = d.loans.find((x) => x.id === loan.id); syncRule(d, l, 'loan', null); d.loans = d.loans.filter((x) => x.id !== loan.id); });
      return true;
    } : null,
  });
}

function investmentForm(inv, type = 'SIP') {
  const today = F.todayISO();
  const t = inv?.type || type;
  const monthly = t === 'SIP' || t === 'RD';
  const rule = inv?.ruleId ? D().recurring.find((r) => r.id === inv.ruleId) : null;
  const fields = [
    { name: 'name', label: 'Name', type: 'text', placeholder: { SIP: 'Nifty 50 index fund', RD: 'Post office RD', FD: 'SBI FD', Other: 'Stocks / PPF / gold' }[t] },
    { name: 'amount', label: monthly ? 'Monthly amount' : t === 'FD' ? 'Deposit amount' : 'Amount invested', type: 'money' },
    { name: 'startDate', label: monthly ? 'First instalment date' : 'Start date', type: 'date' },
  ];
  if (t === 'SIP') fields.push({ name: 'rate', label: 'Expected return (% per year)', type: 'percent', required: false, hint: 'Used to estimate value until you enter the actual value.' });
  if (t === 'RD' || t === 'FD') fields.push({ name: 'rate', label: 'Interest rate (% per year)', type: 'percent' }, { name: 'tenure', label: 'Tenure (months)', type: 'int', min: 1, max: 600 });
  if (t === 'FD') fields.push({ name: 'comp', label: 'Interest compounding', type: 'select', options: [['4', 'Quarterly'], ['12', 'Monthly'], ['1', 'Yearly'], ['0', 'Simple interest']] });
  if (t === 'SIP') fields.push({ name: 'endDate', label: 'Stop date', type: 'date', required: false });
  if (t === 'SIP' || t === 'Other') fields.push({ name: 'currentValue', label: 'Current value', type: 'money', required: false, hint: 'Update this from your statement or app.' });
  if (monthly) {
    fields.push({ name: 'auto', label: 'Add the instalment as a saving every month', type: 'checkbox' },
      { name: 'from', label: 'Start adding from month', type: 'month', required: false, showIf: (v) => v.auto, hint: 'Leave empty to start with the next instalment due.' });
  } else if (!inv) {
    fields.push({ name: 'record', label: 'Also record this amount as money saved on the start date', type: 'checkbox' });
  }
  openForm({
    title: `${inv ? 'Edit' : 'Add'} ${t === 'Other' ? 'investment' : t}`,
    values: inv ? { ...inv, comp: String(inv.comp), auto: !!inv.ruleId, from: rule?.start?.slice(0, 7) } : { startDate: today, auto: true, comp: '4' },
    fields,
    onSubmit: (v) => commit((d) => {
      let i = inv ? d.investments.find((x) => x.id === inv.id) : null;
      if (!i) { i = { id: uid(), type: t, ruleId: null }; d.investments.push(i); }
      const cvChanged = v.currentValue != null && v.currentValue !== i.currentValue;
      Object.assign(i, { name: v.name, amount: v.amount, startDate: v.startDate, rate: v.rate ?? 0, tenure: v.tenure ?? null,
        endDate: v.endDate ?? null, comp: v.comp != null ? Number(v.comp) : 4, currentValue: v.currentValue ?? null });
      if (cvChanged) i.valueAsOf = today;
      if (monthly) {
        let end = null;
        if (t === 'RD' && v.tenure) end = F.nthMonthly(v.startDate, v.tenure - 1);
        if (t === 'SIP' && v.endDate) end = v.endDate;
        syncRule(d, i, 'inv', v.auto ? { name: `${t} · ${v.name}`, type: 'saving', category: d.categories.saving.includes(t) ? t : d.categories.saving[0],
          amount: v.amount, freq: 1, start: autoStart(v.startDate, v.from), end } : null);
        runRecurring();
      } else if (v.record) {
        const cat = d.categories.saving.includes(t) ? t : d.categories.saving[d.categories.saving.length - 1];
        d.transactions.push({ id: uid(), date: v.startDate, type: 'saving', amount: v.amount, category: cat, note: v.name });
      }
    }),
    onDelete: inv ? async () => {
      if (!(await confirmBox('Delete this investment? Past entries stay in your transactions.', { okLabel: 'Delete', danger: true }))) return false;
      commit((d) => { const i = d.investments.find((x) => x.id === inv.id); syncRule(d, i, 'inv', null); d.investments = d.investments.filter((x) => x.id !== inv.id); });
      return true;
    } : null,
  });
}

function goalForm(goal, preset = {}) {
  const rule = goal?.ruleId ? D().recurring.find((r) => r.id === goal.ruleId) : null;
  const nextFirst = `${F.addMonths(F.monthKey(new Date()), 1)}-01`;
  openForm({
    title: goal ? 'Edit goal' : 'New goal',
    values: goal
      ? { ...goal, saved: F.round2(goalSaved(goal)), deduct: true, monthly: rule?.amount, autoStart: rule?.start ?? nextFirst }
      : { deduct: true, autoStart: nextFirst, ...preset },
    fields: [
      { name: 'name', label: 'Goal', type: 'text', placeholder: 'Goa trip, emergency fund…' },
      { name: 'target', label: 'Target amount', type: 'money', min: 1 },
      { name: 'targetDate', label: 'Target date', type: 'date', required: false },
      { name: 'saved', label: goal ? 'Saved so far' : 'Amount to put aside now', type: 'money', min: 0, required: false,
        hint: goal ? 'Change this to add to or take from the goal.' : 'Leave empty to start from zero.' },
      { name: 'deduct', label: 'Deduct the amount added from this month\'s money (recorded as a saving today)', type: 'checkbox' },
      { name: 'monthly', label: 'Auto-save every month', type: 'money', required: false, hint: 'Adds a saving towards this goal on each due date.' },
      { name: 'autoStart', label: 'First auto-save on', type: 'date', showIf: (v) => v.monthly?.trim() },
    ],
    onSubmit: (v) => commit((d) => {
      let g = goal ? d.goals.find((x) => x.id === goal.id) : null;
      if (!g) { g = { id: uid(), ruleId: null, initial: 0 }; d.goals.push(g); }
      Object.assign(g, { name: v.name, target: v.target, targetDate: v.targetDate });
      // Bring "saved so far" to the amount entered. Money added is recorded as a saving entry
      // today (so it comes out of this month's money) unless the box is unticked.
      const delta = F.round2((v.saved ?? 0) - goalSaved(g));
      if (delta > 0 && v.deduct) {
        d.transactions.push({ id: uid(), date: F.todayISO(), type: 'saving', amount: delta, goalId: g.id, note: `Saved for ${v.name}`,
          category: d.categories.saving.includes('Goal') ? 'Goal' : d.categories.saving[0] });
      } else if (delta !== 0) {
        g.initial = F.round2((g.initial || 0) + delta);
      }
      syncRule(d, g, 'goal', v.monthly ? { name: `Goal · ${v.name}`, type: 'saving', category: d.categories.saving.includes('Goal') ? 'Goal' : d.categories.saving[0],
        amount: v.monthly, freq: 1, start: v.autoStart || nextFirst, end: v.targetDate || null } : null);
      runRecurring();
    }),
    onDelete: goal ? async () => {
      if (!(await confirmBox('Delete this goal? Saving entries stay in your transactions.', { okLabel: 'Delete', danger: true }))) return false;
      commit((d) => { const g = d.goals.find((x) => x.id === goal.id); syncRule(d, g, 'goal', null); d.goals = d.goals.filter((x) => x.id !== goal.id); });
      return true;
    } : null,
  });
}

function recurringForm(rule) {
  if (rule?.link) {
    toast('This entry is managed by its loan, investment or goal — edit it there.');
    return;
  }
  openForm({
    title: rule ? 'Edit recurring entry' : 'New recurring entry',
    intro: 'Salary, rent, insurance premiums, subscriptions — added automatically on each due date.',
    values: rule ? { ...rule, freq: String(rule.freq) } : { type: 'expense', freq: '1', active: true, start: F.todayISO() },
    fields: [
      { name: 'name', label: 'Name', type: 'text', placeholder: 'Salary, rent, LIC premium, Netflix…' },
      { name: 'type', label: 'Type', type: 'select', options: Object.entries(TYPES) },
      { name: 'amount', label: 'Amount', type: 'money' },
      { name: 'category', label: 'Category', type: 'select', options: (v) => D().categories[v.type] || [] },
      { name: 'freq', label: 'Repeats', type: 'select', options: FREQS.map(([n, l]) => [String(n), l]) },
      { name: 'start', label: 'First payment date', type: 'date', hint: 'Later payments fall on the same day of the month.' },
      { name: 'end', label: 'End date', type: 'date', required: false, hint: 'Leave empty if it has no end.' },
      { name: 'active', label: 'Active', type: 'checkbox' },
    ],
    validate: (v) => { if (v.end && v.end < v.start) throw new FieldError('The end date must be after the first payment date.'); },
    onSubmit: (v) => commit((d) => {
      let r = rule ? d.recurring.find((x) => x.id === rule.id) : null;
      if (!r) { r = { id: uid(), last: null, link: null }; d.recurring.push(r); }
      Object.assign(r, withCompat({ ...r, name: v.name, type: v.type, amount: v.amount, category: v.category, freq: Number(v.freq),
        start: v.start, end: v.end || null, active: v.active }));
      runRecurring();
    }),
    onDelete: rule ? async () => {
      if (!(await confirmBox('Stop and delete this recurring entry? Past entries stay.', { okLabel: 'Delete', danger: true }))) return false;
      commit((d) => { d.recurring = d.recurring.filter((x) => x.id !== rule.id); });
      return true;
    } : null,
  });
}

function budgetForm() {
  const cats = D().categories.expense;
  openForm({
    title: 'Monthly budgets',
    intro: 'Leave a category empty for no limit.',
    values: { ...D().budgets },
    fields: cats.map((c) => ({ name: c, label: c, type: 'money', min: 1, required: false })),
    onSubmit: (v) => commit((d) => {
      d.budgets = {};
      for (const c of cats) if (v[c]) d.budgets[c] = v[c];
    }),
  });
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
const TITLES = { home: 'Overview', txns: 'Transactions', plans: 'Plans', advisor: 'Advisor', reports: 'Reports', settings: 'Settings' };
const NAV = [['home', 'Home', '⌂'], ['txns', 'Entries', '≡'], ['plans', 'Plans', '◎'], ['advisor', 'Advisor', '✦'], ['reports', 'Reports', '▤'], ['settings', 'Settings', '⚙']];

function render() {
  if (!state.data) return;
  const y = scrollY;
  const view = { home: homeView, txns: txnsView, plans: plansView, advisor: advisorView, reports: reportsView, settings: settingsView }[state.view]();
  clear(root).append(
    h('header', { class: 'topbar' },
      h('h1', null, TITLES[state.view]),
      h('div', { class: 'topbar-right' },
        state.mode === 'cloud' ? h('button', { type: 'button', id: 'sync-status', class: `sync ${state.sync.status}`, title: 'Sync now', onclick: () => sync() }, STATUS_TEXT[state.sync.status] || '') : null,
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Lock now', title: 'Lock now', onclick: () => lock() }, '🔒'))),
    h('main', { class: 'content' }, view),
    state.view !== 'settings' ? h('button', { class: 'fab', type: 'button', 'aria-label': 'Add entry', onclick: () => txnForm() }, '+') : '',
    h('nav', { class: 'tabbar', 'aria-label': 'Sections' }, NAV.map(([id, label, icon]) =>
      h('button', { type: 'button', class: state.view === id ? 'on' : '', 'aria-current': state.view === id ? 'page' : null,
        onclick: () => { state.view = id; render(); scrollTo(0, 0); } },
        h('span', { class: 'tab-icon', 'aria-hidden': 'true' }, icon), h('span', null, label)))));
  scrollTo(0, y);
}

const card = (title, ...kids) => h('section', { class: 'card' }, title ? h('h2', null, title) : null, ...kids);
const tile = (label, value, extra = '') => h('div', { class: `tile ${extra}` }, h('span', { class: 'tile-label' }, label), h('span', { class: 'tile-value num' }, money(value)));
const empty = (text, btnLabel, onclick) => h('div', { class: 'empty' }, h('p', null, text), btnLabel ? h('button', { class: 'btn primary', type: 'button', onclick }, btnLabel) : null);

function progress(pct, status = 'ok', label) {
  const fill = h('span', { class: `bar-fill ${status}` });
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  return h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': Math.round(pct), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': label || null }, fill);
}

function budgetStatus(spent, limit) {
  const pct = (spent / limit) * 100;
  if (pct > 100) return ['over', `Over by ${money(spent - limit)}`, '▲'];
  if (pct >= 80) return ['near', `${money(limit - spent)} left`, '!'];
  return ['ok', `${money(limit - spent)} left`, '✓'];
}

function homeView() {
  const d = D();
  const mk = F.monthKey(new Date());
  const t = monthTotals(mk);
  const left = t.income - t.expense - t.saving;
  const snap = snapshot();
  const parts = [];

  if (!d.transactions.length && !d.loans.length && !d.investments.length && !d.goals.length && !d.recurring.length) {
    parts.push(card('Welcome 👋',
      h('p', null, 'Start by adding your salary and fixed costs as recurring entries, then your loans, SIPs, FDs and goals. Everything stays encrypted on this device.'),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', type: 'button', onclick: () => recurringForm() }, 'Add salary / rent'),
        h('button', { class: 'btn', type: 'button', onclick: () => loanForm() }, 'Add a loan'),
        h('button', { class: 'btn', type: 'button', onclick: () => goalForm() }, 'Add a goal'))));
  }

  parts.push(card('Snapshot', h('div', { class: 'tiles' },
    tile('Net worth', snap.netWorth, snap.netWorth < 0 ? 'neg' : ''),
    tile('Investments', snap.invValue),
    tile('Goal savings', snap.goalsSaved),
    tile('Loans outstanding', snap.loanOut)),
  snap.emiTotal ? h('p', { class: 'muted small' }, `EMIs: ${money(snap.emiTotal)} a month${t.income ? ` · ${Math.round((snap.emiTotal / t.income) * 100)}% of this month's income` : ''}`) : null));

  const adv = runAdvisor();
  if (!adv.empty) {
    const top = adv.actions[0];
    parts.push(h('button', { type: 'button', class: 'card as-btn advisor-teaser', onclick: () => { state.view = 'advisor'; render(); scrollTo(0, 0); } },
      h('div', { class: `score small-score ${scoreStatus(adv.score)}` }, h('span', { class: 'num' }, String(adv.score))),
      h('div', null,
        h('div', { class: 'strong' }, `Financial health: ${adv.grade}`),
        h('div', { class: 'muted small' }, top.level === 'good' ? top.title : `Next step: ${top.title}`)),
      h('span', { 'aria-hidden': 'true' }, '›')));
  }

  parts.push(card(monthLabel(mk),
    h('div', { class: 'tiles' }, tile('Money in', t.income), tile('Spent', t.expense), tile('Saved & invested', t.saving), tile('Left over', left, left < 0 ? 'neg' : 'pos'))));

  // Monthly savings = what is left after spending AND after money put into SIPs, FDs and goals.
  const kept = left;
  if (d.settings.savingsTarget > 0) {
    const pct = (kept / d.settings.savingsTarget) * 100;
    parts.push(card('Monthly savings target',
      h('div', { class: 'row-between' }, h('span', null, `${money(Math.max(0, kept))} of ${money(d.settings.savingsTarget)}`), h('span', { class: 'muted' }, pct >= 100 ? '✓ Target reached' : `${Math.max(0, Math.round(pct))}%`)),
      progress(pct, pct >= 100 ? 'ok' : 'neutral', 'Savings target'),
      h('p', { class: 'muted small' }, 'Savings = money in − spent − saved & invested this month (the "Left over" amount).')));
  } else {
    parts.push(h('button', { class: 'link-btn block', type: 'button', onclick: () => { state.view = 'settings'; render(); } }, 'Set a monthly savings target →'));
  }

  const up = upcoming(30);
  parts.push(card('Coming up (30 days)', up.length
    ? h('ul', { class: 'list' }, up.map((u) => h('li', { class: 'list-row' },
      h('div', null, h('div', null, u.name), h('div', { class: 'muted small' }, dateLabel(u.date))),
      h('span', { class: `num amt ${u.type}` }, `${u.type === 'income' || u.type === 'maturity' ? '+' : '−'}${money(u.amount)}`))))
    : h('p', { class: 'muted' }, 'Nothing due. Recurring entries, EMIs, SIPs and FD maturities show up here.')));

  const budgets = Object.entries(d.budgets);
  if (budgets.length) {
    parts.push(card('Budgets this month', h('div', { class: 'budget-list' }, budgets.map(([cat, limit]) => {
      const spent = t.byCat[cat] || 0;
      const [st, text, icon] = budgetStatus(spent, limit);
      return h('div', { class: 'budget' },
        h('div', { class: 'row-between' }, h('span', null, cat), h('span', { class: `status ${st}` }, h('span', { 'aria-hidden': 'true' }, icon), ` ${text}`)),
        progress((spent / limit) * 100, st, `${cat} budget`),
        h('div', { class: 'muted small' }, `${money(spent)} of ${money(limit)}`));
    }))));
  }


  if (d.goals.length) {
    parts.push(card('Goals', d.goals.slice(0, 4).map((g) => {
      const saved = goalSaved(g);
      const pct = (saved / g.target) * 100;
      return h('div', { class: 'budget' },
        h('div', { class: 'row-between' }, h('span', null, g.name), h('span', { class: 'muted' }, `${Math.min(100, Math.round(pct))}%`)),
        progress(pct, pct >= 100 ? 'ok' : 'neutral', g.name),
        h('div', { class: 'muted small' }, `${money(saved)} of ${money(g.target)}`));
    })));
  }
  return parts;
}

function monthNav(onChange) {
  return h('div', { class: 'month-nav' },
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous month', onclick: () => { state.month = F.addMonths(state.month, -1); onChange(); } }, '‹'),
    h('strong', null, monthLabel(state.month)),
    h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next month', onclick: () => { state.month = F.addMonths(state.month, 1); onChange(); } }, '›'));
}

function txnsView() {
  const mk = state.month;
  const q = state.filter.q.toLowerCase();
  const list = D().transactions
    .filter((t) => t.date.startsWith(mk) && (state.filter.type === 'all' || t.type === state.filter.type) &&
      (!q || t.category.toLowerCase().includes(q) || t.note.toLowerCase().includes(q)))
    .sort((a, b) => b.date.localeCompare(a.date));
  const totals = monthTotals(mk);

  const search = h('input', { type: 'search', placeholder: 'Search category or note', value: state.filter.q, maxlength: 60, 'aria-label': 'Search' });
  let debounce;
  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      state.filter.q = search.value.slice(0, 60);
      render();
      const el = document.querySelector('input[type=search]');
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    }, 250);
  });

  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter by type' },
    [['all', 'All'], ['income', 'In'], ['expense', 'Spent'], ['saving', 'Saved']].map(([k, l]) =>
      h('button', { type: 'button', class: state.filter.type === k ? 'chip on' : 'chip', 'aria-pressed': state.filter.type === k ? 'true' : 'false',
        onclick: () => { state.filter.type = k; render(); } }, l)));

  const groups = new Map();
  for (const t of list) { if (!groups.has(t.date)) groups.set(t.date, []); groups.get(t.date).push(t); }

  return [
    monthNav(render),
    h('div', { class: 'summary-line' },
      h('span', null, 'In ', h('strong', { class: 'num' }, money(totals.income))),
      h('span', null, 'Spent ', h('strong', { class: 'num' }, money(totals.expense))),
      h('span', null, 'Saved ', h('strong', { class: 'num' }, money(totals.saving)))),
    search, chips,
    list.length ? [...groups].map(([date, items]) => h('section', { class: 'card tight' },
      h('h3', { class: 'date-head' }, dateLabel(date)),
      h('ul', { class: 'list' }, items.map((t) => h('li', null,
        h('button', { type: 'button', class: 'list-row as-btn', onclick: () => txnForm(t) },
          h('div', null,
            h('div', null, t.category, t.ruleId ? h('span', { class: 'badge' }, 'auto') : null),
            t.note ? h('div', { class: 'muted small' }, t.note) : null),
          h('span', { class: `num amt ${t.type}` }, `${t.type === 'income' ? '+' : '−'}${money2(t.amount)}`)))))))
      : empty('No entries for this month yet.', 'Add an entry', () => txnForm()),
  ];
}

function plansView() {
  const subs = [['loans', 'Loans'], ['inv', 'Investments'], ['goals', 'Goals'], ['recurring', 'Recurring'], ['budgets', 'Budgets']];
  const body = { loans: loansPane, inv: investmentsPane, goals: goalsPane, recurring: recurringPane, budgets: budgetsPane }[state.sub]();
  return [
    h('div', { class: 'chips scroll', role: 'tablist' }, subs.map(([k, l]) =>
      h('button', { type: 'button', role: 'tab', 'aria-selected': state.sub === k ? 'true' : 'false', class: state.sub === k ? 'chip on' : 'chip',
        onclick: () => { state.sub = k; render(); } }, l))),
    body,
  ];
}

function loansPane() {
  const loans = D().loans;
  if (!loans.length) return empty('Track home, car, personal or education loans. FinTrack works out the EMI, interest and balance left.', 'Add a loan', () => loanForm());
  const today = F.todayISO();
  let emiSum = 0, out = 0;
  const cards = loans.map((l) => {
    const sm = F.loanSummary(l, today);
    if (sm.left > 0) emiSum += sm.emi;
    out += sm.outstanding;
    return h('button', { type: 'button', class: 'card as-btn', onclick: () => loanForm(l) },
      h('div', { class: 'row-between' }, h('h2', null, l.name), h('span', { class: 'num strong' }, `${money(sm.emi)}/mo`)),
      l.lender ? h('div', { class: 'muted small' }, l.lender) : null,
      progress((sm.paid / l.tenure) * 100, sm.left ? 'neutral' : 'ok', `${l.name} repaid`),
      h('dl', { class: 'facts' },
        h('div', null, h('dt', null, 'Balance left'), h('dd', { class: 'num' }, money(sm.outstanding))),
        h('div', null, h('dt', null, 'EMIs paid'), h('dd', null, `${sm.paid} of ${l.tenure}`)),
        h('div', null, h('dt', null, 'Rate'), h('dd', null, `${l.rate}%`)),
        h('div', null, h('dt', null, 'Total interest'), h('dd', { class: 'num' }, money(sm.totalInterest))),
        h('div', null, h('dt', null, sm.nextDue ? 'Next EMI' : 'Status'), h('dd', null, sm.nextDue ? dateLabel(sm.nextDue) : 'Closed ✓')),
        h('div', null, h('dt', null, 'Ends'), h('dd', null, dateLabel(sm.endDate)))));
  });
  return [
    h('div', { class: 'tiles two' }, tile('Total EMIs / month', emiSum), tile('Total outstanding', out)),
    ...cards,
    h('button', { type: 'button', class: 'btn wide', onclick: () => loanForm() }, '+ Add loan'),
  ];
}

function investmentsPane() {
  const invs = D().investments;
  const today = F.todayISO();
  const addRow = h('div', { class: 'btn-row' }, ['SIP', 'FD', 'RD', 'Other'].map((t) =>
    h('button', { type: 'button', class: 'btn', onclick: () => investmentForm(null, t) }, `+ ${t === 'Other' ? 'Other' : t}`)));
  if (!invs.length) return [empty('Add your SIPs, fixed deposits, recurring deposits and other investments.'), addRow];
  let invested = 0, current = 0;
  const cards = invs.map((i) => {
    const sm = F.investmentSummary(i, today);
    invested += sm.invested; current += sm.current;
    const gain = sm.current - sm.invested;
    const facts = [
      h('div', null, h('dt', null, 'Invested'), h('dd', { class: 'num' }, money(sm.invested))),
      h('div', null, h('dt', null, sm.estimated ? 'Value (est.)' : 'Value'), h('dd', { class: 'num' }, money(sm.current))),
      h('div', null, h('dt', null, 'Gain'), h('dd', { class: 'num' }, `${gain >= 0 ? '+' : '−'}${money(Math.abs(gain))}`)),
    ];
    if (sm.installments != null) facts.push(h('div', null, h('dt', null, 'Instalments'), h('dd', null, String(sm.installments))));
    if (sm.maturityDate) facts.push(h('div', null, h('dt', null, sm.matured ? 'Matured' : 'Matures'), h('dd', null, dateLabel(sm.maturityDate))),
      h('div', null, h('dt', null, 'Maturity value'), h('dd', { class: 'num' }, money(sm.maturityValue))));
    if (i.rate) facts.push(h('div', null, h('dt', null, i.type === 'SIP' ? 'Expected return' : 'Rate'), h('dd', null, `${i.rate}%`)));
    return h('button', { type: 'button', class: 'card as-btn', onclick: () => investmentForm(i) },
      h('div', { class: 'row-between' }, h('h2', null, i.name), h('span', { class: 'badge' }, i.type)),
      (i.type === 'SIP' || i.type === 'RD') ? h('div', { class: 'muted small' }, `${money(i.amount)} every month on day ${Number(i.startDate.slice(8, 10))}`) : null,
      h('dl', { class: 'facts' }, facts),
      i.valueAsOf ? h('div', { class: 'muted small' }, `Value updated ${dateLabel(i.valueAsOf)}`) : null);
  });
  return [
    h('div', { class: 'tiles three' }, tile('Invested', invested), tile('Current value', current), tile('Gain', current - invested, current < invested ? 'neg' : 'pos')),
    ...cards, addRow,
    h('p', { class: 'muted small' }, 'Values marked (est.) are calculated from the rate you entered. Enter the actual value from your statement for an exact figure.'),
  ];
}

function goalsPane() {
  const goals = D().goals;
  if (!goals.length) return empty('Save for a trip, a gadget, an emergency fund or a down payment.', 'New goal', () => goalForm());
  const today = F.todayISO();
  return [
    ...goals.map((g) => {
      const saved = goalSaved(g);
      const pct = (saved / g.target) * 100;
      const rule = g.ruleId ? D().recurring.find((r) => r.id === g.ruleId) : null;
      let need = null;
      if (g.targetDate && saved < g.target) {
        const months = Math.max(1, F.monthsDiff(today.slice(0, 7), g.targetDate.slice(0, 7)));
        need = (g.target - saved) / months;
      }
      return h('section', { class: 'card' },
        h('div', { class: 'row-between' }, h('h2', null, g.name), h('span', { class: 'muted' }, `${Math.min(100, Math.round(pct))}%`)),
        progress(pct, pct >= 100 ? 'ok' : 'neutral', g.name),
        h('dl', { class: 'facts' },
          h('div', null, h('dt', null, 'Saved'), h('dd', { class: 'num' }, money(saved))),
          h('div', null, h('dt', null, 'Target'), h('dd', { class: 'num' }, money(g.target))),
          g.targetDate ? h('div', null, h('dt', null, 'By'), h('dd', null, dateLabel(g.targetDate))) : null,
          need ? h('div', null, h('dt', null, 'Needed / month'), h('dd', { class: 'num' }, money(need))) : null,
          rule ? h('div', null, h('dt', null, 'Auto-saving'), h('dd', { class: 'num' }, `${money(rule.amount)}/mo`)) : null),
        need && rule && rule.amount < need ? h('p', { class: 'status near small' }, `! Auto-save is ${money(need - rule.amount)} a month short of the target date.`) : null,
        pct >= 100 ? h('p', { class: 'status ok small' }, '✓ Goal reached') : null,
        h('div', { class: 'btn-row' },
          h('button', { type: 'button', class: 'btn', onclick: () => goalForm(g) }, 'Edit goal')));
    }),
    h('button', { type: 'button', class: 'btn wide', onclick: () => goalForm() }, '+ New goal'),
  ];
}

function recurringPane() {
  const rules = D().recurring;
  const add = h('button', { type: 'button', class: 'btn wide', onclick: () => recurringForm() }, '+ New recurring entry');
  if (!rules.length) return [empty('Add salary, rent, subscriptions and other fixed monthly entries. They are added automatically when due.'), add];
  const today = F.todayISO();
  return [
    card(null, h('ul', { class: 'list' }, rules.map((r) => {
      const next = r.active ? nextRuleDate(r, today) : null;
      return h('li', null, h('button', { type: 'button', class: 'list-row as-btn', onclick: () => recurringForm(r) },
        h('div', null,
          h('div', null, r.name, r.link ? h('span', { class: 'badge' }, r.link.kind === 'inv' ? 'investment' : r.link.kind) : null, r.active ? null : h('span', { class: 'badge' }, 'paused')),
          h('div', { class: 'muted small' }, `${r.category} · ${freqLabel(r.freq)}${next ? ` · next ${dateLabel(next)}` : r.active ? ' · ended' : ''}`)),
        h('span', { class: `num amt ${r.type}` }, `${r.type === 'income' ? '+' : '−'}${money(r.amount)}`)));
    }))),
    add,
  ];
}

function budgetsPane() {
  const t = monthTotals(F.monthKey(new Date()));
  const entries = Object.entries(D().budgets);
  return [
    entries.length ? card('This month', h('div', { class: 'budget-list' }, entries.map(([cat, limit]) => {
      const spent = t.byCat[cat] || 0;
      const [st, text, icon] = budgetStatus(spent, limit);
      return h('div', { class: 'budget' },
        h('div', { class: 'row-between' }, h('span', null, cat), h('span', { class: `status ${st}` }, h('span', { 'aria-hidden': 'true' }, icon), ` ${text}`)),
        progress((spent / limit) * 100, st, `${cat} budget`),
        h('div', { class: 'muted small' }, `${money(spent)} of ${money(limit)}`));
    }))) : empty('Set a monthly limit for categories like food, shopping or travel.'),
    h('button', { type: 'button', class: 'btn wide', onclick: budgetForm }, entries.length ? 'Edit budgets' : 'Set budgets'),
  ];
}

// ---------------------------------------------------------------------------
// Advisor (all analysis runs on this device — see advisor.js)
// ---------------------------------------------------------------------------
const LEVEL = {
  high: { icon: '▲', cls: 'over', label: 'Do first' },
  medium: { icon: '!', cls: 'near', label: 'Important' },
  low: { icon: '•', cls: 'info', label: 'Nice to do' },
  good: { icon: '✓', cls: 'ok', label: 'Good' },
};
const pct = (x) => `${Math.round(x * 100)}%`;
const monthsText = (m) => (m >= 24 ? `${(m / 12).toFixed(1)} years` : `${m} month${m === 1 ? '' : 's'}`);

function runAdvisor() {
  setFormatter(money);
  return analyze(D(), F.todayISO(), D().settings.needs);
}

function scoreStatus(score) {
  return score >= 80 ? 'ok' : score >= 60 ? 'neutral' : score >= 40 ? 'near' : 'over';
}

function advisorView() {
  const a = runAdvisor();
  if (a.empty) {
    return empty(a.reason === 'no-income'
      ? 'Add your income (for example salary as a recurring entry) so the advisor can work out a plan.'
      : 'Add at least one month of income and spending, and the advisor will analyse it and suggest a plan.',
    'Add an entry', () => txnForm());
  }
  const basisText = a.partial
    ? `Based on ${monthLabel(a.basis[0])} so far — advice gets better after a full month.`
    : `Based on your ${a.months === 1 ? monthLabel(a.basis[0]) : `average for ${monthLabel(a.basis[a.basis.length - 1], false)} – ${monthLabel(a.basis[0], false)}`} · income ${money(a.income)}/month`;

  return [
    // ---- Health score
    card('Financial health',
      h('div', { class: 'score-row' },
        h('div', { class: `score ${scoreStatus(a.score)}` }, h('span', { class: 'num' }, String(a.score)), h('small', null, '/100')),
        h('div', null, h('div', { class: `status ${scoreStatus(a.score) === 'neutral' ? 'info' : scoreStatus(a.score)}` }, a.grade), h('div', { class: 'muted small' }, basisText))),
      h('div', { class: 'parts' }, a.parts.map((p) => h('div', { class: 'part' },
        h('div', { class: 'row-between small' }, h('span', null, p.label), h('span', { class: `status ${p.s >= 0.8 ? 'ok' : p.s >= 0.5 ? 'near' : 'over'}` }, p.s >= 0.8 ? 'Good' : p.s >= 0.5 ? 'Fair' : 'Weak')),
        progress(p.s * 100, p.s >= 0.8 ? 'ok' : p.s >= 0.5 ? 'near' : 'over', p.label))))),

    // ---- Action plan
    card('Your plan', h('ol', { class: 'actions' }, a.actions.map((x) => {
      const lv = LEVEL[x.level];
      return h('li', { class: 'action' },
        h('span', { class: `lvl ${lv.cls}`, title: lv.label, 'aria-label': lv.label }, lv.icon),
        h('div', null,
          h('div', { class: 'action-title' }, x.title),
          h('div', { class: 'muted small' }, x.detail),
          x.applyBudgets ? h('button', { type: 'button', class: 'btn small-btn', onclick: () => applySuggestedBudgets(x.applyBudgets) }, 'Set these as monthly budgets') : null,
          x.createEmergency ? h('button', { type: 'button', class: 'btn small-btn', onclick: () => goalForm(null, { name: 'Emergency fund', target: x.createEmergency.target, monthly: x.createEmergency.monthly || '' }) }, 'Create emergency fund goal') : null));
    }))),

    // ---- Budget split
    card('Where your money goes',
      a.split.map((s) => {
        const okay = s.max ? s.pct <= s.target : s.pct >= s.target;
        const fill = h('span', { class: `bar-fill ${okay ? 'ok' : s.pct > s.target + 0.1 || s.pct < 0 ? 'over' : 'near'}` });
        fill.style.width = `${Math.max(0, Math.min(100, s.pct * 100))}%`;
        const mark = h('span', { class: 'target-mark', title: `Target ${pct(s.target)}` });
        mark.style.left = `${s.target * 100}%`;
        return h('div', { class: 'split' },
          h('div', { class: 'row-between' }, h('span', null, s.label), h('span', { class: 'num' }, `${money(s.amount)} · ${pct(s.pct)}`)),
          h('div', { class: 'progress marked' }, fill, mark),
          h('div', { class: `small status ${okay ? 'ok' : 'near'}` }, okay ? `✓ Within the ${s.max ? '≤' : '≥'}${pct(s.target)} guideline` : `! Guideline: ${s.max ? 'at most' : 'at least'} ${pct(s.target)}`));
      }),
      h('p', { class: 'muted small' }, 'Needs = ', D().settings.needs.join(', '), '. Everything else counts as wants. ',
        h('button', { type: 'button', class: 'link-btn inline', onclick: needsForm }, 'Change'))),

    // ---- Suggested monthly plan
    card('Suggested monthly plan', h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Now'), h('th', null, 'Suggested'))),
      h('tbody', null, a.allocation.map((r) => h('tr', null,
        h('td', null, r.label),
        h('td', { class: 'num' }, r.now == null ? '—' : money(r.now)),
        h('td', { class: 'num strong' }, money(r.suggested))))))),
    h('p', { class: 'muted small' }, 'Out of your average monthly income. Savings already going into SIPs and goals are part of the bottom three rows.')),

    // ---- Loans & EMIs
    card('Loans & EMIs',
      a.emi > 0
        ? [
          h('div', { class: 'row-between' }, h('span', null, 'EMIs vs income'), h('span', { class: `status ${a.emiRatio <= 0.3 ? 'ok' : a.emiRatio <= 0.4 ? 'near' : 'over'}` },
            `${a.emiRatio <= 0.3 ? '✓' : a.emiRatio <= 0.4 ? '!' : '▲'} ${pct(a.emiRatio)} of income`)),
          h('p', { class: 'muted small' }, a.capacityEmi > 500
            ? `Room for about ${money(a.capacityEmi)} more EMI a month while staying under 40% (≈ ${money(a.capacityLoan5y)} loan over 5 years at 9%).`
            : 'No room for another EMI under the 40% limit — avoid new loans for now.'),
          a.loans.map((l) => h('div', { class: 'loan-advice' },
            h('div', { class: 'row-between' }, h('strong', null, `${l.name} · ${l.rate}%`), h('span', { class: 'num muted' }, `${money(l.outstanding)} left · ${monthsText(l.monthsLeft)}`)),
            h('div', { class: 'small' }, l.verdict === 'prepay'
              ? '▲ High interest: prepaying this gives a guaranteed return above most safe investments.'
              : l.verdict === 'invest'
                ? '• Low interest: investing spare money (e.g. equity SIP) usually earns more than prepaying, and home loans give tax benefits.'
                : '! Middle ground: split spare money between prepaying and investing.'),
            h('div', { class: 'muted small' }, `One extra EMI a year → saves ${money(l.extraEmi.saves)}, ends ${monthsText(l.extraEmi.monthsCut)} early. `,
              `One-time ${money(l.lump.amount)} prepayment → saves ${money(l.lump.saves)}, ends ${monthsText(l.lump.monthsCut)} early.`))),
        ]
        : h('p', { class: 'muted' }, 'No active loans. 🎉 If you plan one, keep total EMIs under 30–40% of income.')),

    // ---- Savings & goals
    card('Savings & goals',
      h('div', { class: 'budget' },
        h('div', { class: 'row-between' }, h('span', null, 'Emergency fund'), h('span', { class: 'muted small' }, `${a.efMonths.toFixed(1)} of 6 months`)),
        progress((a.efSaved / (a.efTarget || 1)) * 100, a.efMonths >= 6 ? 'ok' : a.efMonths >= 3 ? 'near' : 'over', 'Emergency fund'),
        h('div', { class: 'muted small' }, a.hasEfGoal ? `${money(a.efSaved)} of ${money(a.efTarget)}` : `Target ${money(a.efTarget)} — create a goal named "Emergency fund" to track it.`)),
      a.goals.filter((g) => !g.isEmergency).map((g) => h('div', { class: 'budget' },
        h('div', { class: 'row-between' }, h('span', null, g.name),
          h('span', { class: `small status ${g.done ? 'ok' : g.onTrack ? 'ok' : g.hasDate ? 'near' : 'info'}` },
            g.done ? '✓ Reached' : g.onTrack ? '✓ On track' : g.hasDate ? '! Behind' : '• No target date')),
        progress((g.saved / g.target) * 100, g.done || g.onTrack ? 'ok' : 'near', g.name),
        h('div', { class: 'muted small' }, g.done ? `${money(g.saved)} saved` : [
          `${money(g.saved)} of ${money(g.target)}`,
          g.need ? ` · needs ${money(Math.round(g.need / 100) * 100)}/month` : '',
          g.pace ? ` · saving ${money(g.pace)}/month` : '',
          g.eta ? ` · at this pace done in ${monthsText(g.eta)}` : '',
        ].join('')))),
      h('div', { class: 'row-between small' }, h('span', null, 'Savings rate (3-month avg.)'),
        h('span', { class: `status ${a.savingsRate >= 0.2 ? 'ok' : a.savingsRate >= 0.1 ? 'near' : 'over'}` }, pct(a.savingsRate)))),

    // ---- Spending leaks
    card('Spending leaks', (() => {
      const items = [
        ...a.overBudget.map((b) => [b.over ? 'over' : 'near', `${b.category}: ${b.over ? `over budget — ${money(b.spent)} of ${money(b.limit)}` : `heading for ${money(b.projected)} vs ${money(b.limit)} budget`}`]),
        ...a.pace.filter((p) => !a.overBudget.some((b) => b.category === p.category)).map((p) => ['near', `${p.category}: ${money(p.soFar)} so far, on pace for ${money(p.projected)} (usually ${money(p.usual)})`]),
        ...a.rising.map((r) => ['near', r.before > 0
          ? `${r.category} rose to ${money(r.now)} in ${monthLabel(r.month, false)} (+${pct(r.pct)} vs before)`
          : `${r.category}: ${money(r.now)} in ${monthLabel(r.month, false)}, new compared with earlier months`]),
        ...a.bigOnes.map((t) => ['info', `Big spend: ${money(t.amount)} on ${t.category}${t.note ? ` (${t.note})` : ''} · ${dateLabel(t.date)}`]),
      ];
      return [
        items.length
          ? h('ul', { class: 'leaks' }, items.map(([cls, text]) => h('li', null, h('span', { class: `lvl ${cls}`, 'aria-hidden': 'true' }, cls === 'over' ? '▲' : cls === 'near' ? '!' : '•'), h('span', null, text))))
          : h('p', { class: 'status ok' }, '✓ No leaks spotted — spending is in line with your usual months.'),
        a.subscriptions.length ? h('div', { class: 'subs' },
          h('div', { class: 'row-between small' }, h('strong', null, 'Recurring bills & subscriptions'), h('span', { class: 'num' }, `${money(a.subsMonthly)}/month · ${money(a.subsMonthly * 12)}/year`)),
          h('div', { class: 'muted small' }, a.subscriptions.map((s) => `${s.name} ${money(s.amount)}${s.freq === 1 ? '/mo' : s.freq === 12 ? '/yr' : ` every ${s.freq} mo`}`).join(' · ')),
          h('div', { class: 'muted small' }, 'Cancel the ones you no longer use.')) : null,
      ];
    })()),

    h('p', { class: 'muted small center' }, 'General guidance from your own numbers, worked out on this device. Not professional financial advice.'),
  ];
}

function applySuggestedBudgets(cuts) {
  commit((d) => { for (const c of cuts) if (d.categories.expense.includes(c.category)) d.budgets[c.category] = Math.max(1, c.suggested); });
  toast(`Budgets set for ${cuts.map((c) => c.category).join(', ')}.`);
}

function needsForm() {
  const cats = D().categories.expense.filter((c) => c !== 'EMI');
  const current = new Set(D().settings.needs);
  openForm({
    title: 'Needs vs wants',
    intro: 'Tick the categories that are essential (needs). The rest count as wants. EMIs are always counted separately.',
    values: Object.fromEntries(cats.map((c) => [c, current.has(c)])),
    fields: cats.map((c) => ({ name: c, label: c, type: 'checkbox' })),
    onSubmit: (v) => commit((d) => { d.settings.needs = cats.filter((c) => v[c]); }),
  });
}

function reportsView() {
  const mk = state.month;
  const rows = [];
  for (let i = 5; i >= 0; i--) {
    const m = F.addMonths(mk, -i);
    const t = monthTotals(m);
    rows.push({ mk: m, label: monthLabel(m, false), income: t.income, expense: t.expense, saving: t.saving });
  }
  const t = monthTotals(mk);
  const cats = Object.entries(t.byCat).sort((a, b) => b[1] - a[1]);
  let items = cats.slice(0, 8).map(([label, value]) => ({ label, value, budget: D().budgets[label] }));
  if (cats.length > 8) items.push({ label: 'Other categories', value: cats.slice(8).reduce((s, c) => s + c[1], 0) });

  const year = mk.slice(0, 4);
  const yt = { income: 0, expense: 0, saving: 0 };
  for (const x of D().transactions) if (x.date.startsWith(year)) yt[x.type] += x.amount;
  const rate = yt.income ? Math.round(((yt.income - yt.expense) / yt.income) * 100) : null;

  const tableToggle = h('button', { type: 'button', class: 'link-btn', 'aria-pressed': state.showTable ? 'true' : 'false',
    onclick: () => { state.showTable = !state.showTable; render(); } }, state.showTable ? 'Show chart' : 'Show as table');

  const flow = state.showTable
    ? h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Month'), h('th', null, 'In'), h('th', null, 'Spent'), h('th', null, 'Saved'), h('th', null, 'Left'))),
      h('tbody', null, rows.map((r) => h('tr', null, h('td', null, r.label), h('td', { class: 'num' }, money(r.income)), h('td', { class: 'num' }, money(r.expense)),
        h('td', { class: 'num' }, money(r.saving)), h('td', { class: 'num' }, money(r.income - r.expense - r.saving)))))))
    : cashFlowChart(rows, money, compact, Math.min(720, document.documentElement.clientWidth) - 66);

  return [
    monthNav(render),
    card('Last 6 months', flow, tableToggle),
    card(`Spending by category · ${monthLabel(mk)}`, categoryBars(items, money),
      Object.keys(D().budgets).length ? h('p', { class: 'muted small' }, 'The thin line marks the category budget.') : null),
    card(`Year ${year}`, h('div', { class: 'tiles' }, tile('Money in', yt.income), tile('Spent', yt.expense), tile('Saved & invested', yt.saving),
      h('div', { class: 'tile' }, h('span', { class: 'tile-label' }, 'Savings rate'), h('span', { class: 'tile-value num' }, rate == null ? '—' : `${rate}%`)))),
  ];
}

// ---------------------------------------------------------------------------
// Settings, backup, CSV
// ---------------------------------------------------------------------------
function settingsView() {
  const d = D();
  const row = (label, sub, onclick, cls = '') => h('li', null, h('button', { type: 'button', class: `list-row as-btn ${cls}`, onclick },
    h('div', null, h('div', null, label), sub ? h('div', { class: 'muted small' }, sub) : null), h('span', { 'aria-hidden': 'true' }, '›')));
  const isCloud = state.mode === 'cloud';
  const syncSub = () => {
    const s = state.sync;
    if (s.status === 'synced' && s.last) return `Synced at ${new Date(s.last).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    return STATUS_TEXT[s.status] || 'Not synced yet';
  };
  let account = null;
  if (isCloud) {
    account = card('Account', h('ul', { class: 'list' },
      h('li', { class: 'list-row' }, h('div', null, h('div', null, '👤 ', state.acct.username), h('div', { class: 'muted small' }, 'Signed in · data encrypted before sync'))),
      state.sync.status === 'signedout'
        ? row('Sign in again', 'Your session expired — enter your PIN to resume syncing', reauthForm)
        : row('Sync now', syncSub(), async () => { await sync(); render(); }),
      row('Change PIN', 'Use the new PIN on all your devices', changePinForm),
      row('Sign out of this device', 'Your data stays in your account', signOutDevice),
      row('Delete account', 'Permanently deletes your synced data', deleteCloudAccount, 'danger-text')));
  } else if (cloud.enabled) {
    account = card('Cloud sync', h('p', { class: 'muted small' }, 'Off — data is only on this device. Create an account (user ID + PIN) to use FinTrack on other devices.'),
      h('button', { type: 'button', class: 'btn primary', onclick: enableSyncForm }, 'Turn on sync'));
  }
  return [
    account,
    card('Preferences', h('ul', { class: 'list' },
      row('Monthly savings target', d.settings.savingsTarget ? money(d.settings.savingsTarget) : 'Not set', savingsTargetForm),
      row('Currency', d.settings.currency, currencyForm),
      row('Auto-lock', `After ${d.settings.autoLockMin} min of inactivity`, autoLockForm),
      row('Categories', 'Add or remove categories', categoriesForm))),
    card('Security', h('ul', { class: 'list' },
      isCloud ? null : row('Change passcode', null, changePasscodeForm),
      row('Lock now', null, () => lock()),
      cloud.enabled ? row('Switch user', 'Lock and pick another account', () => { lock(); renderStart(true); }) : null)),
    card('Backup', h('ul', { class: 'list' },
      row('Export encrypted backup', isCloud ? 'A .json file protected with your PIN' : 'A .json file only your passcode can open', exportBackup),
      row('Restore from backup', isCloud ? 'Replaces your data on all your devices' : 'Replaces the data on this device', importBackup),
      row('Export transactions to CSV', 'Unencrypted — open in Excel', exportCsv))),
    isCloud ? null : card('Danger zone', h('ul', { class: 'list' }, row('Erase device-only data', 'Removes this device-only data', eraseAll, 'danger-text'))),
    h('p', { class: 'muted small center' }, isCloud
      ? 'Your data is encrypted (AES-256-GCM) on this device before it is synced. Forgot your PIN? Use "Forgot PIN?" on the lock screen and the code sent to your email.'
      : 'FinTrack keeps all data encrypted (AES-256-GCM) in this browser. Nothing is sent to any server. Export a backup regularly — clearing browser data deletes it.'),
  ];
}

// ---- Account actions ----
function enableSyncForm() {
  openForm({
    title: 'Turn on sync',
    intro: 'Your current data moves into the account. From then on you sign in with your user ID and PIN, on any device.',
    values: { kind: 'signup' },
    fields: [
      { name: 'kind', label: 'I want to', type: 'select', options: [['signup', 'Create a new account'], ['signin', 'Sign in to my existing account (merge)']] },
      { name: 'username', label: 'User ID', type: 'text', max: 20, hint: '3–20 characters: letters, numbers, _ or .' },
      { name: 'email', label: 'Email (for recovering a forgotten PIN)', type: 'email', showIf: (v) => v.kind === 'signup' },
      { name: 'email2', label: 'Confirm email', type: 'email', showIf: (v) => v.kind === 'signup' },
      { name: 'pin', label: '6-digit PIN', type: 'pin' },
      { name: 'pin2', label: 'Confirm PIN', type: 'pin', showIf: (v) => v.kind === 'signup' },
    ],
    submitLabel: 'Turn on sync',
    validate: (v) => {
      if (!USERNAME_RE.test(v.username.toLowerCase())) throw new FieldError(cloudMessage({ kind: 'bad_username' }));
      if (v.kind === 'signup') {
        if (v.email !== v.email2) throw new FieldError('The two emails do not match.');
        if (v.pin !== v.pin2) throw new FieldError('The two PINs do not match.');
        if (WEAK_PINS.has(v.pin)) throw new FieldError('That PIN is too easy to guess. Choose another.');
      }
    },
    onSubmit: async (v) => {
      const u = v.username.toLowerCase();
      let r;
      try {
        const access = v.kind === 'signup' ? await cloud.register(u, v.email, v.pin) : await cloud.login(u, v.pin);
        r = await resume(access, state.data);
      } catch (e) { throw new FieldError(cloudMessage(e)); }
      await saveChain;
      await enterCloud(r, v.pin);
      await store.del('vault');
      toast('Sync is on. Sign in with the same user ID and PIN on your other devices.');
    },
  });
}

function reauthForm() {
  openForm({
    title: 'Sign in again',
    fields: [{ name: 'pin', label: '6-digit PIN', type: 'pin' }],
    submitLabel: 'Sign in',
    onSubmit: async (v) => {
      let access;
      try { access = await cloud.login(state.acct.username, v.pin); } catch (e) { throw new FieldError(cloudMessage(e)); }
      if (access.session.uid !== state.acct.uid) throw new FieldError('That PIN belongs to a different account.');
      state.session = access.session;
      await saveSession();
      await rewrapLocal(v.pin);
      await sync();
      render();
    },
  });
}

// Re-wraps this device's copy of the data key with a (new) PIN.
function rewrapLocal(pin) {
  const { acct, dkRaw } = state;
  if (!acct || !dkRaw) return saveChain;
  return queue(async () => {
    const k = acctKey(acct.uid);
    const rec = await store.get(k);
    if (!rec) return;
    rec.wrap = await wrapDK(pin, dkRaw);
    await store.put(k, rec);
  });
}

function changePinForm() {
  openForm({
    title: 'Change PIN',
    intro: 'You need to be online. Your other devices will use the new PIN from their next unlock.',
    fields: [
      { name: 'current', label: 'Current PIN', type: 'pin' },
      { name: 'next', label: 'New 6-digit PIN', type: 'pin', autocomplete: 'new-password' },
      { name: 'confirm', label: 'Confirm new PIN', type: 'pin', autocomplete: 'new-password' },
    ],
    validate: (v) => {
      if (v.next !== v.confirm) throw new FieldError('The new PINs do not match.');
      if (WEAK_PINS.has(v.next)) throw new FieldError('That PIN is too easy to guess. Choose another.');
    },
    onSubmit: async (v) => {
      try {
        await cloud.changePin(await accessToken(), v.current, v.next);
      } catch (e) { throw new FieldError(cloudMessage(e)); }
      await rewrapLocal(v.next);
      toast('PIN changed.');
    },
  });
}

async function signOutDevice() {
  if (state.sync.dirty) await sync();
  const warn = state.sync.dirty ? ' Some recent changes have NOT been synced yet and will be lost.' : '';
  const ok = await confirmBox(`This removes your data from this device. It stays in your account, and you can sign in again any time.${warn}`,
    { title: 'Sign out of this device?', okLabel: 'Sign out', danger: !!warn });
  if (!ok) return;
  const { acct, session } = state;
  if (session) await cloud.signOut(session.access);
  await saveChain;
  lock();
  await removeAccount(acct.uid);
  state.acct = null;
  state.mode = 'local';
  renderStart(true);
}

async function deleteCloudAccount() {
  const ok = await confirmBox('This permanently deletes your account and all synced data from the server and this device. Export a backup first if you might need it.',
    { title: 'Delete account?', okLabel: 'Delete account', danger: true, requireText: 'DELETE' });
  if (!ok) return;
  try {
    await cloud.deleteAccount(await accessToken());
  } catch (e) { toast(cloudMessage(e)); return; }
  const { acct } = state;
  await saveChain;
  lock();
  await removeAccount(acct.uid);
  state.acct = null;
  state.mode = 'local';
  renderStart(true);
  toast('Your account was deleted.');
}

function savingsTargetForm() {
  openForm({
    title: 'Monthly savings target', values: { target: D().settings.savingsTarget || '' },
    fields: [{ name: 'target', label: 'Amount to save each month', type: 'money', min: 0, required: false, hint: 'Leave empty to turn off.' }],
    onSubmit: (v) => commit((d) => { d.settings.savingsTarget = v.target || 0; }),
  });
}

function currencyForm() {
  openForm({
    title: 'Currency', values: { currency: D().settings.currency },
    fields: [{ name: 'currency', label: 'Currency', type: 'select', options: CURRENCIES }],
    onSubmit: (v) => { setCurrency(v.currency); commit((d) => { d.settings.currency = v.currency; }); },
  });
}

function autoLockForm() {
  openForm({
    title: 'Auto-lock', values: { min: String(D().settings.autoLockMin) },
    fields: [{ name: 'min', label: 'Lock after inactivity', type: 'select', options: [1, 2, 5, 10, 15, 30].map((m) => [String(m), `${m} minute${m > 1 ? 's' : ''}`]) }],
    onSubmit: (v) => { commit((d) => { d.settings.autoLockMin = Number(v.min); }); resetIdle(); },
  });
}

function categoriesForm() {
  openForm({
    title: 'Categories',
    intro: 'One category per line. Removing a category does not change existing entries.',
    values: {},
    fields: [
      { name: 'type', label: 'Type', type: 'select', options: Object.entries(TYPES) },
      { name: 'add', label: 'Add category', type: 'text', max: 40, required: false },
      { name: 'remove', label: 'Remove category', type: 'select', required: false, options: (v) => [['', '—'], ...(D().categories[v.type] || [])] },
    ],
    onSubmit: (v) => {
      // Validate before mutating so a rejected submit leaves the data untouched.
      const list = D().categories[v.type];
      if (v.add && !list.includes(v.add) && list.length >= 100) throw new FieldError('Too many categories.');
      if (v.remove && list.length <= 1) throw new FieldError('Keep at least one category.');
      commit((d) => {
        let next = d.categories[v.type];
        if (v.add && !next.includes(v.add)) next = [...next, v.add];
        if (v.remove) next = next.filter((c) => c !== v.remove);
        d.categories[v.type] = next;
        if (v.remove && v.type === 'expense') delete d.budgets[v.remove];
      });
    },
  });
}

function changePasscodeForm() {
  openForm({
    title: 'Change passcode',
    fields: [
      { name: 'current', label: 'Current passcode', type: 'password', min: 1 },
      { name: 'next', label: 'New passcode', type: 'password', min: 6, autocomplete: 'new-password' },
      { name: 'confirm', label: 'Confirm new passcode', type: 'password', min: 6, autocomplete: 'new-password' },
    ],
    validate: (v) => { if (v.next !== v.confirm) throw new FieldError('New passcodes do not match.'); },
    onSubmit: async (v) => {
      const vault = await store.get('vault');
      try { await unseal(await deriveKey(v.current, fromB64(vault.salt), vault.iterations), vault); } catch { throw new FieldError('Current passcode is wrong.'); }
      const salt = newSalt();
      const key = await deriveKey(v.next, salt, ITERATIONS);
      Object.assign(state, { key, salt, iterations: ITERATIONS });
      await persist();
      toast('Passcode changed. Old backups still need the old passcode.');
    },
  });
}

function downloadBackup(vault) {
  download(`fintrack-backup-${F.todayISO()}.json`, JSON.stringify(vault), 'application/json');
  toast('Encrypted backup downloaded.');
}

async function exportBackup() {
  if (state.mode !== 'cloud') { downloadBackup(await seal(state.key, state.salt, state.iterations, state.data)); return; }
  // Account mode: protect the file with the PIN (you'll need that PIN to restore it).
  openForm({
    title: 'Export encrypted backup',
    intro: 'The file is encrypted with your current PIN. Keep it somewhere safe; you will need this PIN to restore it.',
    fields: [{ name: 'pin', label: 'Your 6-digit PIN', type: 'pin' }],
    submitLabel: 'Download',
    onSubmit: async (v) => {
      const salt = newSalt();
      downloadBackup(await seal(await deriveKey(v.pin, salt, ITERATIONS), salt, ITERATIONS, state.data));
    },
  });
}

async function importBackup() {
  const file = await pickFile('application/json,.json');
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) { toast('That file is too large to be a FinTrack backup.'); return; }
  let vault;
  try { vault = JSON.parse(await file.text()); } catch { vault = null; }
  if (!isVault(vault)) { toast('That is not a FinTrack backup file.'); return; }
  openForm({
    title: 'Restore backup',
    intro: 'Enter the passcode or PIN that was used when this backup was made. Your current data will be replaced; your current PIN or passcode stays the same.',
    fields: [{ name: 'pass', label: 'Backup passcode or PIN', type: 'password', min: 1 }],
    submitLabel: 'Restore',
    onSubmit: async (v) => {
      let data;
      try { data = normalize(await unseal(await deriveKey(v.pass, fromB64(vault.salt), vault.iterations), vault)); } catch { throw new FieldError('Wrong passcode, or the file is damaged.'); }
      state.data = data;
      setCurrency(data.settings.currency);
      runRecurring();
      await persist();
      render();
      toast('Backup restored.');
    },
  });
}

function csvCell(v) {
  let s = String(v ?? '');
  // Neutralise spreadsheet formula injection (CWE-1236).
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function exportCsv() {
  const ok = await confirmBox('The CSV file is NOT encrypted. Anyone with the file can read your transactions.', { title: 'Export unencrypted CSV?', okLabel: 'Export' });
  if (!ok) return;
  const goals = Object.fromEntries(D().goals.map((g) => [g.id, g.name]));
  const lines = [['Date', 'Type', 'Category', 'Amount', 'Note', 'Goal', 'Auto'].join(',')];
  for (const t of [...D().transactions].sort((a, b) => a.date.localeCompare(b.date))) {
    lines.push([t.date, TYPES[t.type], t.category, t.amount.toFixed(2), t.note, goals[t.goalId] || '', t.ruleId ? 'yes' : ''].map(csvCell).join(','));
  }
  download(`fintrack-transactions-${F.todayISO()}.csv`, '﻿' + lines.join('\r\n'), 'text/csv');
}

async function eraseAll() {
  const ok = await confirmBox('This deletes the device-only data. Export a backup first if you might need it. Signed-in accounts on this device are not affected.', { title: 'Erase device-only data?', okLabel: 'Erase', danger: true, requireText: 'ERASE' });
  if (!ok) return;
  await saveChain;
  lock();
  await store.del('vault');
  await store.del('lock');
  renderStart(true);
}

boot().catch((e) => {
  console.error(e?.name);
  clear(root).append(h('div', { class: 'lock' }, h('h1', null, 'FinTrack'), h('p', null, 'Something went wrong while starting. Reload the page to try again.')));
});
