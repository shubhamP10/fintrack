// DOM helpers. All user-controlled text goes through textContent / createTextNode;
// innerHTML is never used, which keeps the app free of XSS sinks.
import { validDate } from './finance.js';

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  setAttrs(el, attrs);
  append(el, kids);
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  setAttrs(el, attrs, true);
  append(el, kids);
  return el;
}

function setAttrs(el, attrs, svg = false) {
  if (!attrs) return;
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'innerHTML' || k === 'outerHTML' || k === 'style') throw new Error(`Attribute ${k} not allowed`);
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.setAttribute('class', v);
    else if (!svg && (k === 'value' || k === 'checked' || k === 'hidden' || k === 'disabled')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

export function clear(el) {
  while (el.firstChild) el.firstChild.remove();
  return el;
}

// ---- Formatting ----
let currency = 'INR';
let fmt0, fmt2;
export function setCurrency(code) {
  currency = code;
  const locale = code === 'INR' ? 'en-IN' : undefined;
  fmt0 = new Intl.NumberFormat(locale, { style: 'currency', currency: code, maximumFractionDigits: 0 });
  fmt2 = new Intl.NumberFormat(locale, { style: 'currency', currency: code, minimumFractionDigits: 0, maximumFractionDigits: 2 });
}
setCurrency('INR');

export const money = (n) => fmt0.format(Math.round(n || 0));
export const money2 = (n) => fmt2.format(n || 0);

export function compact(n) {
  const sym = fmt0.formatToParts(0).find((p) => p.type === 'currency')?.value || '';
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  const trim = (x) => String(Number(x.toFixed(x < 10 ? 1 : 0)));
  if (currency === 'INR') {
    if (a >= 1e7) return `${sign}${sym}${trim(a / 1e7)}Cr`;
    if (a >= 1e5) return `${sign}${sym}${trim(a / 1e5)}L`;
  } else {
    if (a >= 1e9) return `${sign}${sym}${trim(a / 1e9)}B`;
    if (a >= 1e6) return `${sign}${sym}${trim(a / 1e6)}M`;
  }
  if (a >= 1e3) return `${sign}${sym}${trim(a / 1e3)}K`;
  return `${sign}${sym}${Math.round(a)}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthLabel = (mk, long = true) => {
  const [y, m] = mk.split('-').map(Number);
  return long ? `${MONTHS_LONG[m - 1]} ${y}` : `${MONTHS[m - 1]} ${String(y).slice(2)}`;
};
export const dateLabel = (iso) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
};

// ---- Toast ----
let toastTimer;
export function toast(msg) {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div', { id: 'toast', class: 'toast', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

// ---- Forms ----
export class FieldError extends Error {}

const INPUT_TYPES = { money: 'text', number: 'text', int: 'number', percent: 'text', date: 'date', month: 'month', text: 'text', password: 'password', email: 'email', pin: 'password' };
export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
const STRIP_CTRL = /[\u0000-\u001f\u007f]/g;

export function parseField(f, raw) {
  if (f.type === 'checkbox') return !!raw;
  const v = typeof raw === 'string' ? (f.type === 'password' ? raw : raw.trim()) : raw;
  if (v === '' || v == null) {
    if (f.required === false) return null;
    throw new FieldError(`${f.label} is required.`);
  }
  switch (f.type) {
    case 'money':
    case 'number':
    case 'percent': {
      const n = Number(String(v).replace(/,/g, ''));
      const min = f.min ?? (f.type === 'money' ? 0.01 : 0);
      const max = f.max ?? (f.type === 'percent' ? 100 : 1e12);
      if (!Number.isFinite(n) || n < min || n > max) throw new FieldError(`${f.label} must be between ${min} and ${max}.`);
      return Math.round(n * 100) / 100;
    }
    case 'int': {
      const n = Number(v);
      if (!Number.isInteger(n) || n < f.min || n > f.max) throw new FieldError(`${f.label} must be a whole number from ${f.min} to ${f.max}.`);
      return n;
    }
    case 'date':
      if (!validDate(v)) throw new FieldError(`${f.label} is not a valid date.`);
      return v;
    case 'month':
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) throw new FieldError(`${f.label} is not a valid month.`);
      return v;
    case 'password':
      if (v.length < (f.min ?? 6) || v.length > (f.max ?? 128)) throw new FieldError(`${f.label} must be ${f.min ?? 6}–${f.max ?? 128} characters.`);
      return v;
    case 'pin':
      if (!/^\d{6}$/.test(raw)) throw new FieldError(`${f.label} must be exactly 6 digits.`);
      return raw;
    case 'email': {
      const e = v.toLowerCase();
      if (e.length > 254 || !EMAIL_RE.test(e)) throw new FieldError('Enter a valid email address.');
      return e;
    }
    case 'select':
      return v;
    default: {
      const t = v.replace(STRIP_CTRL, '');
      if (t.length > (f.max ?? 80)) throw new FieldError(`${f.label} must be at most ${f.max ?? 80} characters.`);
      return t;
    }
  }
}

const optVal = (o) => String(Array.isArray(o) ? o[0] : o);
const optLabel = (o) => String(Array.isArray(o) ? o[1] : o);

/**
 * Opens a modal form. fields: [{name,label,type,options?,required?,min?,max?,hint?,showIf?}]
 * options may be a function of the current raw values (for dependent selects).
 */
export function openForm({ title, intro, fields, values = {}, submitLabel = 'Save', onSubmit, onDelete, deleteLabel = 'Delete', validate }) {
  const dlg = h('dialog', { class: 'sheet', 'aria-label': title });
  const err = h('p', { class: 'form-error', role: 'alert' });
  let uid = 0;
  const rows = fields.map((f) => {
    const id = `fld-${f.name}-${Date.now().toString(36)}-${uid++}`;
    let input;
    if (f.type === 'select') {
      input = h('select', { id, name: f.name });
    } else if (f.type === 'checkbox') {
      input = h('input', { id, name: f.name, type: 'checkbox' });
      input.checked = !!values[f.name];
    } else {
      input = h('input', {
        id,
        name: f.name,
        type: INPUT_TYPES[f.type] || 'text',
        inputmode: f.type === 'money' || f.type === 'number' || f.type === 'percent' ? 'decimal' : f.type === 'int' || f.type === 'pin' ? 'numeric' : null,
        min: f.type === 'int' ? f.min : null,
        max: f.type === 'int' ? f.max : null,
        maxlength: f.type === 'text' ? (f.max ?? 80) : f.type === 'password' ? (f.max ?? 128) : f.type === 'pin' ? 6 : null,
        autocomplete: f.type === 'password' || f.type === 'pin' ? (f.autocomplete || 'current-password') : f.type === 'email' ? 'email' : 'off',
        placeholder: f.placeholder || null,
        required: f.required !== false,
      });
      if (values[f.name] != null) input.value = String(values[f.name]);
    }
    const label = h('span', { class: 'field-label' }, f.label, f.required === false && f.type !== 'checkbox' ? h('span', { class: 'opt' }, ' (optional)') : null);
    const wrap = f.type === 'checkbox'
      ? h('label', { class: 'field check', for: id }, input, label)
      : h('label', { class: 'field', for: id }, label, input, f.hint ? h('span', { class: 'hint' }, f.hint) : null);
    return { f, wrap, input };
  });

  const raw = () => Object.fromEntries(rows.map(({ f, input }) => [f.name, f.type === 'checkbox' ? input.checked : input.value]));

  function refresh(first = false) {
    for (const { f, wrap, input } of rows) {
      if (f.type === 'select') {
        // Read values afresh for each select, so a dependent list (e.g. Category) sees
        // the value an earlier select (e.g. Type) was just given.
        const opts = typeof f.options === 'function' ? f.options(raw()) : f.options;
        const prev = first ? String(values[f.name] ?? '') : input.value;
        clear(input);
        for (const o of opts) input.append(h('option', { value: optVal(o) }, optLabel(o)));
        if (opts.some((o) => optVal(o) === prev)) input.value = prev;
      }
      wrap.hidden = f.showIf ? !f.showIf(raw()) : false;
    }
  }

  const form = h('form', { novalidate: true, class: 'form' },
    h('h2', null, title),
    intro ? h('p', { class: 'muted' }, intro) : null,
    rows.map((r) => r.wrap),
    err,
    h('div', { class: 'form-actions' },
      onDelete ? h('button', { type: 'button', class: 'btn danger-ghost', onclick: async () => { if (await onDelete()) dlg.close(); } }, deleteLabel) : null,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel'),
      h('button', { type: 'submit', class: 'btn primary' }, submitLabel)));

  form.addEventListener('change', () => refresh());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const cur = raw();
    const out = {};
    try {
      for (const { f, wrap, input } of rows) {
        if (wrap.hidden) { out[f.name] = null; continue; }
        if (f.type === 'select' && ![...input.options].some((o) => o.value === input.value)) throw new FieldError(`Choose a ${f.label}.`);
        out[f.name] = parseField(f, cur[f.name]);
      }
      if (validate) validate(out);
      await onSubmit(out);
      dlg.close();
    } catch (ex) {
      if (ex instanceof FieldError) err.textContent = ex.message;
      else { console.error(ex); err.textContent = 'Something went wrong. Please try again.'; }
    }
  });

  dlg.append(form);
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  refresh(true);
  dlg.showModal();
  const firstInput = rows.find((r) => !r.wrap.hidden)?.input;
  if (firstInput && !matchMedia('(pointer: coarse)').matches) firstInput.focus();
  return dlg;
}

export function confirmBox(message, { title = 'Are you sure?', okLabel = 'Confirm', danger = false, requireText = null } = {}) {
  return new Promise((resolve) => {
    let result = false;
    const dlg = h('dialog', { class: 'sheet small', 'aria-label': title });
    const input = requireText ? h('input', { type: 'text', autocomplete: 'off', 'aria-label': `Type ${requireText} to confirm` }) : null;
    const err = h('p', { class: 'form-error', role: 'alert' });
    const form = h('form', { class: 'form' },
      h('h2', null, title),
      h('p', null, message),
      requireText ? h('label', { class: 'field' }, h('span', { class: 'field-label' }, `Type ${requireText} to confirm`), input) : null,
      err,
      h('div', { class: 'form-actions' },
        h('span', { class: 'spacer' }),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => dlg.close() }, 'Cancel'),
        h('button', { type: 'submit', class: `btn ${danger ? 'danger' : 'primary'}` }, okLabel)));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (requireText && input.value.trim() !== requireText) { err.textContent = `Type ${requireText} exactly.`; return; }
      result = true;
      dlg.close();
    });
    dlg.append(form);
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

export function download(filename, text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept });
    input.addEventListener('change', () => resolve(input.files[0] || null));
    input.click();
  });
}
