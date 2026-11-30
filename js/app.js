import { deriveKey, seal, unseal, newSalt, fromB64, ITERATIONS, isVault } from './crypto.js';
import * as store from './store.js';
import * as F from './finance.js';
import {
  h, clear, money, money2, compact, monthLabel, dateLabel, setCurrency, toast,
  openForm, confirmBox, download, pickFile, FieldError,
} from './ui.js';
import { cashFlowChart, categoryBars } from './charts.js';

// ---------------------------------------------------------------------------
// State. The decrypted data and the key live only in memory and are dropped on lock.
// ---------------------------------------------------------------------------
const root = document.getElementById('app');
const state = {
  key: null, salt: null, iterations: ITERATIONS, data: null,
  view: 'home', sub: 'loans', month: F.monthKey(new Date()),
  filter: { type: 'all', q: '' }, showTable: false,
};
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
    settings: { currency: 'INR', autoLockMin: 5, savingsTarget: 0 },
    categories: structuredClone(DEFAULT_CATS),
    transactions: [], recurring: [], loans: [], investments: [], goals: [], budgets: {},
  };
}

// Defensive normalisation of decrypted data (also used for imported backups).
const str = (v, max = 80) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
const num = (v, min = 0, max = 1e12) => (Number.isFinite(v) && v >= min && v <= max ? v : null);
const isId = (v) => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v);
const isMk = (v) => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

function normalize(d) {
  if (!d || typeof d !== 'object') throw new Error('Invalid data');
  const out = defaultData();
  const st = d.settings || {};
  out.settings.currency = CURRENCIES.includes(st.currency) ? st.currency : 'INR';
  out.settings.autoLockMin = [1, 2, 5, 10, 15, 30].includes(st.autoLockMin) ? st.autoLockMin : 5;
  out.settings.savingsTarget = num(st.savingsTarget) ?? 0;
  for (const t of Object.keys(DEFAULT_CATS)) {
    const list = Array.isArray(d.categories?.[t]) ? d.categories[t].map((c) => str(c, 40)).filter(Boolean) : [];
    out.categories[t] = list.length ? [...new Set(list)].slice(0, 100) : DEFAULT_CATS[t].slice();
  }
  const arr = (a, max = 5000) => (Array.isArray(a) ? a.slice(0, max) : []);
  out.transactions = arr(d.transactions, MAX_TXNS).filter((t) => t && isId(t.id) && F.validDate(t.date) && TYPES[t.type] && num(t.amount, 0.01))
    .map((t) => ({ id: t.id, date: t.date, type: t.type, amount: t.amount, category: str(t.category, 40) || 'Other', note: str(t.note, 120),
      ruleId: isId(t.ruleId) ? t.ruleId : undefined, goalId: isId(t.goalId) ? t.goalId : undefined }));
  out.recurring = arr(d.recurring).filter((r) => r && isId(r.id) && TYPES[r.type] && num(r.amount, 0.01) && Number.isInteger(r.day) && r.day >= 1 && r.day <= 31 && isMk(r.from))
    .map((r) => ({ id: r.id, name: str(r.name) || 'Recurring', type: r.type, amount: r.amount, category: str(r.category, 40) || 'Other', day: r.day,
      from: r.from, until: isMk(r.until) ? r.until : null, last: isMk(r.last) ? r.last : null, active: r.active !== false,
      link: r.link && ['loan', 'inv', 'goal'].includes(r.link.kind) && isId(r.link.id) ? { kind: r.link.kind, id: r.link.id } : null }));
  out.loans = arr(d.loans).filter((l) => l && isId(l.id) && num(l.principal, 1) && num(l.rate, 0, 100) != null && Number.isInteger(l.tenure) && l.tenure >= 1 && l.tenure <= 600 && F.validDate(l.firstEmi))
    .map((l) => ({ id: l.id, name: str(l.name) || 'Loan', lender: str(l.lender), principal: l.principal, rate: l.rate, tenure: l.tenure, firstEmi: l.firstEmi, ruleId: isId(l.ruleId) ? l.ruleId : null }));
  out.investments = arr(d.investments).filter((i) => i && isId(i.id) && ['SIP', 'RD', 'FD', 'Other'].includes(i.type) && num(i.amount, 0.01) && F.validDate(i.startDate))
    .map((i) => ({ id: i.id, type: i.type, name: str(i.name) || i.type, amount: i.amount, rate: num(i.rate, 0, 100) ?? 0, startDate: i.startDate,
      tenure: Number.isInteger(i.tenure) && i.tenure >= 1 && i.tenure <= 600 ? i.tenure : null, endDate: F.validDate(i.endDate) ? i.endDate : null,
      comp: [0, 1, 4, 12].includes(i.comp) ? i.comp : 4, currentValue: num(i.currentValue) ?? null, valueAsOf: F.validDate(i.valueAsOf) ? i.valueAsOf : null,
      ruleId: isId(i.ruleId) ? i.ruleId : null }));
  out.goals = arr(d.goals).filter((g) => g && isId(g.id) && num(g.target, 1))
    .map((g) => ({ id: g.id, name: str(g.name) || 'Goal', target: g.target, targetDate: F.validDate(g.targetDate) ? g.targetDate : null,
      initial: num(g.initial) ?? 0, ruleId: isId(g.ruleId) ? g.ruleId : null }));
  if (d.budgets && typeof d.budgets === 'object') {
    for (const [k, v] of Object.entries(d.budgets)) if (out.categories.expense.includes(k) && num(v, 1)) out.budgets[k] = v;
  }
  return out;
}

const uid = () => crypto.randomUUID();
const D = () => state.data;

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------
function persist() {
  const snapshot = structuredClone(state.data);
  const { key, salt, iterations } = state;
  saveChain = saveChain
    .then(async () => store.put('vault', await seal(key, salt, iterations, snapshot)))
    .catch((e) => { console.error('Save failed', e?.name); toast('Could not save — export a backup from Settings.'); });
  return saveChain;
}

function commit(mutator) {
  mutator(state.data);
  persist();
  render();
}

// ---------------------------------------------------------------------------
// Lock / unlock
// ---------------------------------------------------------------------------
async function boot() {
  if (!window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
    clear(root).append(h('div', { class: 'lock' }, h('h1', null, 'FinTrack'),
      h('p', null, 'This browser cannot run FinTrack securely. Open it over HTTPS (or localhost) in an up-to-date browser.')));
    return;
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  const vault = await store.get('vault');
  if (vault && isVault(vault)) renderUnlock();
  else renderSetup();
}

function lockShell(...kids) {
  clear(root).append(h('div', { class: 'lock' },
    h('div', { class: 'lock-logo', 'aria-hidden': 'true' }, '₹'),
    h('h1', null, 'FinTrack'),
    ...kids));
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
    err, btn);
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
      await persist();
      navigator.storage?.persist?.().catch(() => {});
      startSession();
    } catch (ex) {
      console.error(ex?.name);
      err.textContent = 'Could not set up encryption on this browser.';
      btn.disabled = false; btn.textContent = 'Create passcode';
    }
  });
  lockShell(h('h2', null, 'Set up'), form);
  p1.focus();
}

async function renderUnlock(message) {
  const pw = h('input', { type: 'password', autocomplete: 'current-password', maxlength: 128, id: 'pw', required: true });
  const err = h('p', { class: 'form-error', role: 'alert' }, message || '');
  const btn = h('button', { type: 'submit', class: 'btn primary wide' }, 'Unlock');
  const form = h('form', { class: 'form', novalidate: true },
    h('label', { class: 'field', for: 'pw' }, h('span', { class: 'field-label' }, 'Passcode'), pw), err, btn,
    h('button', { type: 'button', class: 'link-btn', onclick: forgotPasscode }, 'Forgot passcode?'));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const lockInfo = (await store.get('lock')) || { fails: 0, until: 0 };
    const wait = Math.ceil((lockInfo.until - Date.now()) / 1000);
    if (wait > 0) { err.textContent = `Too many attempts. Try again in ${wait}s.`; return; }
    btn.disabled = true; btn.textContent = 'Unlocking…';
    try {
      const vault = await store.get('vault');
      const salt = fromB64(vault.salt);
      const key = await deriveKey(pw.value, salt, vault.iterations);
      const data = normalize(await unseal(key, vault));
      await store.del('lock');
      Object.assign(state, { key, salt, iterations: vault.iterations, data });
      startSession();
    } catch {
      // Escalating delay after 5 failures slows down guessing on a shared device.
      const fails = (lockInfo.fails || 0) + 1;
      const until = fails >= 5 ? Date.now() + Math.min(3600, 30 * 2 ** (fails - 5)) * 1000 : 0;
      await store.put('lock', { fails, until });
      err.textContent = fails >= 5 ? `Wrong passcode. Locked for ${Math.round((until - Date.now()) / 1000)}s.` : 'Wrong passcode.';
      btn.disabled = false; btn.textContent = 'Unlock';
      pw.select();
    }
  });
  lockShell(form);
  pw.focus();
}

async function forgotPasscode() {
  const ok = await confirmBox('Without the passcode your data cannot be decrypted. You can erase everything and start again, then restore an older backup if you know its passcode.',
    { title: 'Reset FinTrack?', okLabel: 'Erase all data', danger: true, requireText: 'ERASE' });
  if (!ok) return;
  await store.clearAll();
  location.reload();
}

function lock(reason) {
  state.key = null; state.data = null; state.salt = null;
  clearTimeout(idleTimer);
  document.querySelectorAll('dialog').forEach((d) => d.close());
  renderUnlock(reason);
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
  hiddenAt = null;
});

let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.data && state.view === 'reports' && !document.querySelector('dialog[open]')) render(); }, 200);
});

function startSession() {
  setCurrency(D().settings.currency);
  runRecurring();
  resetIdle();
  render();
}

// ---------------------------------------------------------------------------
// Domain logic
// ---------------------------------------------------------------------------
function txnFromRule(r, date) {
  return { id: uid(), date, type: r.type, amount: r.amount, category: r.category, note: r.name, ruleId: r.id,
    goalId: r.link?.kind === 'goal' ? r.link.id : undefined };
}

// Adds any recurring entries that have fallen due since they last ran.
function runRecurring() {
  const now = new Date();
  const cur = F.monthKey(now);
  let added = 0;
  for (const r of D().recurring) {
    if (!r.active) continue;
    let m = r.last ? F.addMonths(r.last, 1) : r.from;
    for (let guard = 0; guard < 240 && m <= cur && (!r.until || m <= r.until); guard++) {
      const day = Math.min(r.day, F.daysInMonth(m));
      if (m === cur && day > now.getDate()) break;
      D().transactions.push(txnFromRule(r, `${m}-${F.pad(day)}`));
      r.last = m;
      added++;
      m = F.addMonths(m, 1);
    }
  }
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
  let m = r.last ? F.addMonths(r.last, 1) : r.from;
  for (let i = 0; i < 3; i++, m = F.addMonths(m, 1)) {
    if (r.until && m > r.until) return null;
    const d = `${m}-${F.pad(Math.min(r.day, F.daysInMonth(m)))}`;
    if (d >= today) return d;
  }
  return null;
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
  Object.assign(rule, spec);
}

function defaultFromMonth(day) {
  const now = new Date();
  const cur = F.monthKey(now);
  return day >= now.getDate() ? cur : F.addMonths(cur, 1);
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
    values: loan ? { ...loan, auto: !!loan.ruleId, from: D().recurring.find((r) => r.id === loan.ruleId)?.from } : { firstEmi: today, auto: true },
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
      const day = Number(v.firstEmi.slice(8, 10));
      const startMk = v.firstEmi.slice(0, 7);
      let from = v.from || defaultFromMonth(day);
      if (from < startMk) from = startMk;
      syncRule(d, l, 'loan', v.auto ? { name: `EMI · ${v.name}`, type: 'expense', category: d.categories.expense.includes('EMI') ? 'EMI' : d.categories.expense[0],
        amount: Math.round(sm.emi), day, from, until: sm.endDate.slice(0, 7) } : null);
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
    values: inv ? { ...inv, comp: String(inv.comp), auto: !!inv.ruleId, from: rule?.from } : { startDate: today, auto: true, comp: '4' },
    fields,
    onSubmit: (v) => commit((d) => {
      let i = inv ? d.investments.find((x) => x.id === inv.id) : null;
      if (!i) { i = { id: uid(), type: t, ruleId: null }; d.investments.push(i); }
      const cvChanged = v.currentValue != null && v.currentValue !== i.currentValue;
      Object.assign(i, { name: v.name, amount: v.amount, startDate: v.startDate, rate: v.rate ?? 0, tenure: v.tenure ?? null,
        endDate: v.endDate ?? null, comp: v.comp != null ? Number(v.comp) : 4, currentValue: v.currentValue ?? null });
      if (cvChanged) i.valueAsOf = today;
      if (monthly) {
        const day = Number(v.startDate.slice(8, 10));
        let from = v.from || defaultFromMonth(day);
        if (from < v.startDate.slice(0, 7)) from = v.startDate.slice(0, 7);
        let until = null;
        if (t === 'RD' && v.tenure) until = F.nthMonthly(v.startDate, v.tenure - 1).slice(0, 7);
        if (t === 'SIP' && v.endDate) until = v.endDate.slice(0, 7);
        syncRule(d, i, 'inv', v.auto ? { name: `${t} · ${v.name}`, type: 'saving', category: d.categories.saving.includes(t) ? t : d.categories.saving[0], amount: v.amount, day, from, until } : null);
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

function goalForm(goal) {
  const rule = goal?.ruleId ? D().recurring.find((r) => r.id === goal.ruleId) : null;
  openForm({
    title: goal ? 'Edit goal' : 'New goal',
    values: goal ? { ...goal, monthly: rule?.amount, day: rule?.day ?? 1 } : { day: 1 },
    fields: [
      { name: 'name', label: 'Goal', type: 'text', placeholder: 'Goa trip, emergency fund…' },
      { name: 'target', label: 'Target amount', type: 'money', min: 1 },
      { name: 'targetDate', label: 'Target date', type: 'date', required: false },
      { name: 'initial', label: 'Already saved', type: 'money', min: 0, required: false },
      { name: 'monthly', label: 'Auto-save every month', type: 'money', required: false, hint: 'Adds a saving entry towards this goal each month.' },
      { name: 'day', label: 'On day of month', type: 'int', min: 1, max: 31, showIf: (v) => v.monthly?.trim() },
    ],
    onSubmit: (v) => commit((d) => {
      let g = goal ? d.goals.find((x) => x.id === goal.id) : null;
      if (!g) { g = { id: uid(), ruleId: null }; d.goals.push(g); }
      Object.assign(g, { name: v.name, target: v.target, targetDate: v.targetDate, initial: v.initial ?? 0 });
      const existing = g.ruleId ? d.recurring.find((r) => r.id === g.ruleId) : null;
      syncRule(d, g, 'goal', v.monthly ? { name: `Goal · ${v.name}`, type: 'saving', category: d.categories.saving.includes('Goal') ? 'Goal' : d.categories.saving[0],
        amount: v.monthly, day: v.day || 1, from: existing?.from || defaultFromMonth(v.day || 1), until: v.targetDate ? v.targetDate.slice(0, 7) : null } : null);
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
    intro: 'Salary, rent, subscriptions, insurance — added automatically every month.',
    values: rule || { type: 'expense', day: 1, active: true, from: F.monthKey(new Date()) },
    fields: [
      { name: 'name', label: 'Name', type: 'text', placeholder: 'Salary, rent, Netflix…' },
      { name: 'type', label: 'Type', type: 'select', options: Object.entries(TYPES) },
      { name: 'amount', label: 'Amount', type: 'money' },
      { name: 'category', label: 'Category', type: 'select', options: (v) => D().categories[v.type] || [] },
      { name: 'day', label: 'Day of month', type: 'int', min: 1, max: 31 },
      { name: 'from', label: 'From month', type: 'month' },
      { name: 'until', label: 'Until month', type: 'month', required: false },
      { name: 'active', label: 'Active', type: 'checkbox' },
    ],
    validate: (v) => { if (v.until && v.until < v.from) throw new FieldError('"Until" must be after "From".'); },
    onSubmit: (v) => commit((d) => {
      let r = rule ? d.recurring.find((x) => x.id === rule.id) : null;
      if (!r) { r = { id: uid(), last: null, link: null }; d.recurring.push(r); }
      if (r.last && v.from > r.last) r.last = null;
      Object.assign(r, { name: v.name, type: v.type, amount: v.amount, category: v.category, day: v.day, from: v.from, until: v.until, active: v.active });
      runRecurring();
    }),
    onDelete: rule ? async () => {
      if (!(await confirmBox('Stop and delete this recurring entry? Past entries stay.', { okLabel: 'Delete', danger: true }))) return false;
      commit((d) => { d.recurring = d.recurring.filter((x) => x.id !== rule.id); });
      return true;
    } : null,
  });
}

function goalAddMoney(goal) {
  txnForm(null, { type: 'saving', category: D().categories.saving.includes('Goal') ? 'Goal' : D().categories.saving[0], goalId: goal.id, note: goal.name });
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
const TITLES = { home: 'Overview', txns: 'Transactions', plans: 'Plans', reports: 'Reports', settings: 'Settings' };
const NAV = [['home', 'Home', '⌂'], ['txns', 'Entries', '≡'], ['plans', 'Plans', '◎'], ['reports', 'Reports', '▤'], ['settings', 'Settings', '⚙']];

function render() {
  if (!state.data) return;
  const y = scrollY;
  const view = { home: homeView, txns: txnsView, plans: plansView, reports: reportsView, settings: settingsView }[state.view]();
  clear(root).append(
    h('header', { class: 'topbar' },
      h('h1', null, TITLES[state.view]),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Lock now', title: 'Lock now', onclick: () => lock() }, '🔒')),
    h('main', { class: 'content' }, view),
    state.view !== 'settings' ? h('button', { class: 'fab', type: 'button', 'aria-label': 'Add entry', onclick: () => txnForm() }, '+') : null,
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

  parts.push(card(monthLabel(mk),
    h('div', { class: 'tiles' }, tile('Money in', t.income), tile('Spent', t.expense), tile('Saved & invested', t.saving), tile('Left over', left, left < 0 ? 'neg' : 'pos'))));

  const kept = t.income - t.expense;
  if (d.settings.savingsTarget > 0) {
    const pct = (kept / d.settings.savingsTarget) * 100;
    parts.push(card('Monthly savings target',
      h('div', { class: 'row-between' }, h('span', null, `${money(Math.max(0, kept))} of ${money(d.settings.savingsTarget)}`), h('span', { class: 'muted' }, pct >= 100 ? '✓ Target reached' : `${Math.max(0, Math.round(pct))}%`)),
      progress(pct, pct >= 100 ? 'ok' : 'neutral', 'Savings target'),
      h('p', { class: 'muted small' }, 'Savings = money in − spending this month (includes what went into SIPs, FDs and goals).')));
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

  parts.push(card('Snapshot', h('div', { class: 'tiles' },
    tile('Net worth', snap.netWorth, snap.netWorth < 0 ? 'neg' : ''),
    tile('Investments', snap.invValue),
    tile('Goal savings', snap.goalsSaved),
    tile('Loans outstanding', snap.loanOut)),
  snap.emiTotal ? h('p', { class: 'muted small' }, `EMIs: ${money(snap.emiTotal)} a month${t.income ? ` · ${Math.round((snap.emiTotal / t.income) * 100)}% of this month's income` : ''}`) : null));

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
          h('button', { type: 'button', class: 'btn primary', onclick: () => goalAddMoney(g) }, 'Add money'),
          h('button', { type: 'button', class: 'btn', onclick: () => goalForm(g) }, 'Edit')));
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
          h('div', { class: 'muted small' }, `${r.category} · day ${r.day}${next ? ` · next ${dateLabel(next)}` : r.active ? ' · ended' : ''}`)),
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
  return [
    card('Preferences', h('ul', { class: 'list' },
      row('Monthly savings target', d.settings.savingsTarget ? money(d.settings.savingsTarget) : 'Not set', savingsTargetForm),
      row('Currency', d.settings.currency, currencyForm),
      row('Auto-lock', `After ${d.settings.autoLockMin} min of inactivity`, autoLockForm),
      row('Categories', 'Add or remove categories', categoriesForm))),
    card('Security', h('ul', { class: 'list' },
      row('Change passcode', null, changePasscodeForm),
      row('Lock now', null, () => lock()))),
    card('Backup', h('ul', { class: 'list' },
      row('Export encrypted backup', 'A .json file only your passcode can open', exportBackup),
      row('Restore from backup', 'Replaces the data on this device', importBackup),
      row('Export transactions to CSV', 'Unencrypted — open in Excel', exportCsv))),
    card('Danger zone', h('ul', { class: 'list' }, row('Erase all data', 'Removes everything from this device', eraseAll, 'danger-text'))),
    h('p', { class: 'muted small center' }, 'FinTrack keeps all data encrypted (AES-256-GCM) in this browser. Nothing is sent to any server. Export a backup regularly — clearing browser data deletes it.'),
  ];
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

async function exportBackup() {
  const vault = await seal(state.key, state.salt, state.iterations, state.data);
  download(`fintrack-backup-${F.todayISO()}.json`, JSON.stringify(vault), 'application/json');
  toast('Encrypted backup downloaded.');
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
    intro: 'Enter the passcode that was in use when this backup was made. Your current data will be replaced, and your current passcode stays the same.',
    fields: [{ name: 'pass', label: 'Backup passcode', type: 'password', min: 1 }],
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
  const ok = await confirmBox('This deletes all data on this device. Export a backup first if you might need it.', { title: 'Erase all data?', okLabel: 'Erase', danger: true, requireText: 'ERASE' });
  if (!ok) return;
  state.key = null; state.data = null;
  await saveChain;
  await store.clearAll();
  location.reload();
}

boot().catch((e) => {
  console.error(e?.name);
  clear(root).append(h('div', { class: 'lock' }, h('h1', null, 'FinTrack'), h('p', null, 'Something went wrong while starting. Reload the page to try again.')));
});
