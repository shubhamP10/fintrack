// Pure date and finance helpers (no DOM).

export const pad = (n) => String(n).padStart(2, '0');
export const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
export const toISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayISO = () => toISO(new Date());
export const round2 = (n) => Math.round(n * 100) / 100;

export function addMonths(mk, n) {
  let [y, m] = mk.split('-').map(Number);
  m += n;
  y += Math.floor((m - 1) / 12);
  m = (((m - 1) % 12) + 12) % 12 + 1;
  return `${y}-${pad(m)}`;
}

export function daysInMonth(mk) {
  const [y, m] = mk.split('-').map(Number);
  return new Date(y, m, 0).getDate();
}

export function validDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, m, d] = iso.split('-').map(Number);
  if (y < 1990 || y > 2100 || m < 1 || m > 12) return false;
  return d >= 1 && d <= daysInMonth(`${y}-${pad(m)}`);
}

export function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return toISO(new Date(y, m - 1, d + n));
}

export function daysBetween(aISO, bISO) {
  const [ay, am, ad] = aISO.split('-').map(Number);
  const [by, bm, bd] = bISO.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

export function monthsDiff(aMk, bMk) {
  const [ay, am] = aMk.split('-').map(Number);
  const [by, bm] = bMk.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
}

// Date of the k-th (0-based) monthly payment when the first payment is on startISO.
export function nthMonthly(startISO, k) {
  const day = Number(startISO.slice(8, 10));
  const mk = addMonths(startISO.slice(0, 7), k);
  return `${mk}-${pad(Math.min(day, daysInMonth(mk)))}`;
}

// Monthly payments that fell due from startISO up to and including endISO.
export function occurrencesSince(startISO, endISO) {
  if (endISO < startISO) return 0;
  const sd = Number(startISO.slice(8, 10));
  const ed = Number(endISO.slice(8, 10));
  const emk = endISO.slice(0, 7);
  let n = monthsDiff(startISO.slice(0, 7), emk);
  if (ed >= Math.min(sd, daysInMonth(emk))) n += 1;
  return n;
}

// ---- Loans ----
export function emi(principal, annualRate, months) {
  const r = annualRate / 1200;
  if (!r) return principal / months;
  const f = (1 + r) ** months;
  return (principal * r * f) / (f - 1);
}

export function outstanding(principal, annualRate, months, paid) {
  if (paid >= months) return 0;
  const r = annualRate / 1200;
  const e = emi(principal, annualRate, months);
  if (!r) return Math.max(0, principal - e * paid);
  const f = (1 + r) ** paid;
  return Math.max(0, principal * f - (e * (f - 1)) / r);
}

export function loanSummary(loan, today = todayISO()) {
  const e = emi(loan.principal, loan.rate, loan.tenure);
  const paid = Math.min(loan.tenure, occurrencesSince(loan.firstEmi, today));
  return {
    emi: round2(e),
    paid,
    left: loan.tenure - paid,
    outstanding: round2(outstanding(loan.principal, loan.rate, loan.tenure, paid)),
    totalInterest: round2(e * loan.tenure - loan.principal),
    endDate: nthMonthly(loan.firstEmi, loan.tenure - 1),
    nextDue: paid < loan.tenure ? nthMonthly(loan.firstEmi, paid) : null,
  };
}

// ---- Investments ----
export function fdValue(p, rate, startISO, tenureMonths, comp, asOfISO) {
  const endISO = nthMonthly(startISO, tenureMonths);
  const until = asOfISO < endISO ? asOfISO : endISO;
  const t = Math.max(0, daysBetween(startISO, until)) / 365;
  const r = rate / 100;
  const v = comp ? p * (1 + r / comp) ** (comp * t) : p * (1 + r * t);
  return { value: round2(v), maturityDate: endISO };
}

export function fdMaturity(p, rate, tenureMonths, comp) {
  const t = tenureMonths / 12;
  const r = rate / 100;
  return round2(comp ? p * (1 + r / comp) ** (comp * t) : p * (1 + r * t));
}

// Future value of a monthly contribution paid at the start of each month.
export function annuityValue(amount, annualRate, n) {
  const i = annualRate / 1200;
  if (!i) return amount * n;
  return amount * (((1 + i) ** n - 1) / i) * (1 + i);
}

export function investmentSummary(inv, today = todayISO()) {
  if (inv.type === 'SIP' || inv.type === 'RD') {
    let end = today;
    if (inv.type === 'RD' && inv.tenure) {
      const last = nthMonthly(inv.startDate, inv.tenure - 1);
      if (last < end) end = last;
    }
    if (inv.endDate && inv.endDate < end) end = inv.endDate;
    const n = occurrencesSince(inv.startDate, end);
    const invested = round2(n * inv.amount);
    const estimate = round2(annuityValue(inv.amount, inv.rate || 0, n));
    const current = inv.currentValue > 0 ? inv.currentValue : estimate;
    const out = { installments: n, invested, current, estimated: !(inv.currentValue > 0) };
    if (inv.type === 'RD' && inv.tenure) {
      out.maturityDate = nthMonthly(inv.startDate, inv.tenure);
      out.maturityValue = round2(annuityValue(inv.amount, inv.rate || 0, inv.tenure));
    }
    return out;
  }
  if (inv.type === 'FD') {
    const { value, maturityDate } = fdValue(inv.amount, inv.rate, inv.startDate, inv.tenure, inv.comp, today);
    return {
      invested: inv.amount,
      current: value,
      estimated: true,
      maturityDate,
      maturityValue: fdMaturity(inv.amount, inv.rate, inv.tenure, inv.comp),
      matured: today >= maturityDate,
    };
  }
  return { invested: inv.amount, current: inv.currentValue > 0 ? inv.currentValue : inv.amount, estimated: !(inv.currentValue > 0) };
}

export function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const f of [1, 2, 2.5, 5, 10]) if (f * p >= v) return f * p;
  return 10 * p;
}
