// On-device financial advisor: pure analysis of the user's own data (no DOM, no network).
// Rules of thumb used (common Indian personal-finance guidance):
//   - Needs (incl. EMIs) ≤ 50% of income, wants ≤ 30%, savings & investments ≥ 20%
//   - Total EMIs ≤ 30% of income is comfortable, 30–40% is stretched, > 40% is risky
//   - Emergency fund = 6 months of essential spending (needs + EMIs)
//   - Prepay loans above ~10% interest first; below ~8.5%, investing usually beats prepaying
import * as F from './finance.js';

export const DEFAULT_NEEDS = ['Groceries', 'Rent', 'Bills & utilities', 'Transport & fuel', 'Health', 'Education', 'Insurance', 'Personal care'];
const EMI_CATS = new Set(['EMI']);
const EMERGENCY_RE = /emergen|rainy|buffer|contingen/i;
const T = { needs: 0.5, wants: 0.3, savings: 0.2, emiOk: 0.3, emiMax: 0.4, efMonths: 6 };

const r100 = (n) => Math.round(n / 100) * 100;
const r1000 = (n) => Math.round(n / 1000) * 1000;
const clamp01 = (x) => Math.max(0, Math.min(1, x));

function totalsFor(txns, mk) {
  const t = { income: 0, expense: 0, saving: 0, byCat: {} };
  for (const x of txns) {
    if (!x.date.startsWith(mk)) continue;
    t[x.type] += x.amount;
    if (x.type === 'expense') t.byCat[x.category] = (t.byCat[x.category] || 0) + x.amount;
  }
  return t;
}

const goalSaved = (d, g) => d.transactions.reduce((s, t) => (t.goalId === g.id && t.type === 'saving' ? s + t.amount : s), g.initial || 0);

// Months to repay and total interest for a balance at a fixed EMI, optionally with a yearly extra payment.
export function simulateLoan(balance, annualRate, emi, extraYearly = 0) {
  const r = annualRate / 1200;
  let b = balance;
  let months = 0;
  let interest = 0;
  while (b > 0.5 && months < 1200) {
    const i = b * r;
    interest += i;
    b = b + i - emi;
    months++;
    if (extraYearly && months % 12 === 0 && b > 0) b -= extraYearly;
  }
  return { months, interest, closes: months < 1200 };
}

// Present value of an EMI stream: the loan amount a given EMI can support.
export function loanForEmi(emi, annualRate, months) {
  const r = annualRate / 1200;
  return r ? emi * (1 - (1 + r) ** -months) / r : emi * months;
}

export function analyze(d, today = F.todayISO(), needsList = DEFAULT_NEEDS) {
  const NEEDS = new Set(needsList);
  const cur = today.slice(0, 7);
  const dayOfMonth = Number(today.slice(8, 10));

  // ---- Basis: up to 3 most recent complete months that have INCOME (else the current month).
  // Months with only auto-added EMIs/SIPs (before income was being logged) are skipped, otherwise
  // they would average the income down to nothing.
  const withIncome = new Set(d.transactions.filter((t) => t.type === 'income').map((t) => t.date.slice(0, 7)));
  const hist = [];
  for (let i = 1; i <= 12 && hist.length < 3; i++) {
    const m = F.addMonths(cur, -i);
    if (withIncome.has(m)) hist.push(m);
  }
  const basis = hist.length ? hist : withIncome.has(cur) ? [cur] : [];
  if (!basis.length) return { empty: true, reason: d.transactions.length ? 'no-income' : 'no-data' };
  const per = basis.map((m) => totalsFor(d.transactions, m));
  const n = basis.length || 1;
  const income = per.reduce((s, p) => s + p.income, 0) / n;
  if (!basis.length || income <= 0) return { empty: true, reason: basis.length ? 'no-income' : 'no-data' };

  const catAvg = {};
  for (const p of per) for (const [c, v] of Object.entries(p.byCat)) catAvg[c] = (catAvg[c] || 0) + v / n;

  // ---- EMIs: the larger of logged EMI entries and active loans (covers both ways of tracking)
  const loans = d.loans.map((l) => ({ ...l, sm: F.loanSummary(l, today) })).filter((x) => x.sm.left > 0);
  const emiLoans = loans.reduce((s, x) => s + x.sm.emi, 0);
  const emiLogged = Object.entries(catAvg).filter(([c]) => EMI_CATS.has(c)).reduce((s, [, v]) => s + v, 0);
  const emi = Math.max(emiLoans, emiLogged);

  let needs = 0;
  let wants = 0;
  const wantsCats = [];
  for (const [c, v] of Object.entries(catAvg)) {
    if (EMI_CATS.has(c)) continue;
    if (NEEDS.has(c)) needs += v;
    else { wants += v; wantsCats.push({ category: c, amount: v }); }
  }
  wantsCats.sort((a, b) => b.amount - a.amount);
  const invested = per.reduce((s, p) => s + p.saving, 0) / n;
  const free = income - needs - wants - emi;          // money not spent (saved, invested or left over)
  const unallocated = free - invested;                // left over after savings entries
  const savingsRate = free / income;
  const emiRatio = emi / income;

  // ---- Split vs targets
  const split = [
    { key: 'needs', label: 'Needs (incl. EMIs)', amount: needs + emi, pct: (needs + emi) / income, target: T.needs, max: true },
    { key: 'wants', label: 'Wants', amount: wants, pct: wants / income, target: T.wants, max: true },
    { key: 'savings', label: 'Saved & invested', amount: free, pct: savingsRate, target: T.savings, max: false },
  ];

  // Suggested cuts: enough to reach 20% savings and keep wants ≤ 30%, taken from the biggest wants.
  const cutNeeded = Math.max(0, T.savings * income - free, wants - T.wants * income);
  const cuts = [];
  if (cutNeeded > 0 && wants > 0) {
    // Spread the cut over the wants in proportion to their size, at most 40% off any one category.
    const pool = Math.min(cutNeeded, wants * 0.4);
    for (const w of wantsCats) {
      const cut = Math.min(w.amount * 0.4, pool * (w.amount / wants));
      if (cut >= 200) cuts.push({ category: w.category, now: w.amount, suggested: Math.max(0, r100(w.amount - cut)), saves: r100(cut) });
    }
  }

  // ---- Emergency fund
  const essentials = needs + emi;
  const efTarget = r1000(essentials * T.efMonths);
  const efGoals = d.goals.filter((g) => EMERGENCY_RE.test(g.name));
  const efSaved = efGoals.reduce((s, g) => s + goalSaved(d, g), 0);
  const efMonths = essentials > 0 ? efSaved / essentials : 0;

  // ---- Goals
  const rules = d.recurring || [];
  const goals = d.goals.map((g) => {
    const saved = goalSaved(d, g);
    const rule = g.ruleId ? rules.find((r) => r.id === g.ruleId && r.active) : null;
    const auto = rule ? rule.amount / (rule.freq || 1) : 0;
    const contrib = basis.length
      ? d.transactions.filter((t) => t.goalId === g.id && t.type === 'saving' && basis.includes(t.date.slice(0, 7))).reduce((s, t) => s + t.amount, 0) / n
      : 0;
    const pace = Math.max(auto, contrib);
    let need = null;
    let monthsLeft = null;
    if (g.targetDate && saved < g.target) {
      monthsLeft = Math.max(1, F.monthsDiff(cur, g.targetDate.slice(0, 7)));
      need = (g.target - saved) / monthsLeft;
    }
    const done = saved >= g.target;
    const onTrack = done || (need != null && pace >= need * 0.95);
    const eta = !done && pace > 0 ? Math.ceil((g.target - saved) / pace) : null;
    return { id: g.id, name: g.name, target: g.target, saved, need, pace, monthsLeft, done, onTrack, hasDate: !!g.targetDate, eta, isEmergency: EMERGENCY_RE.test(g.name) };
  });

  // ---- Loans
  const capacityEmi = Math.max(0, T.emiMax * income - emi);
  const loanAdvice = loans
    .map((x) => {
      const base = simulateLoan(x.sm.outstanding, x.rate, x.sm.emi);
      const extra = simulateLoan(x.sm.outstanding, x.rate, x.sm.emi, x.sm.emi); // one extra EMI a year
      const lump = Math.min(x.sm.outstanding, Math.max(10000, r1000(3 * Math.max(0, unallocated))));
      const afterLump = simulateLoan(x.sm.outstanding - lump, x.rate, x.sm.emi);
      return {
        id: x.id, name: x.name, rate: x.rate, emi: x.sm.emi, outstanding: x.sm.outstanding, monthsLeft: base.months,
        interestLeft: base.interest,
        extraEmi: { saves: base.interest - extra.interest, monthsCut: base.months - extra.months },
        lump: { amount: lump, saves: base.interest - afterLump.interest, monthsCut: base.months - afterLump.months },
        verdict: x.rate >= 10 ? 'prepay' : x.rate <= 8.5 ? 'invest' : 'split',
      };
    })
    .sort((a, b) => b.rate - a.rate);

  // ---- Spending leaks
  const rising = [];
  if (hist.length >= 2) {
    const last = per[0].byCat;
    const prevN = per.length - 1;
    for (const [c, v] of Object.entries(last)) {
      if (EMI_CATS.has(c)) continue;
      const prev = per.slice(1).reduce((s, p) => s + (p.byCat[c] || 0), 0) / prevN;
      if (v > prev * 1.25 && v - prev >= 1000) rising.push({ category: c, month: hist[0], now: v, before: prev, pct: prev ? (v - prev) / prev : null });
    }
    rising.sort((a, b) => (b.now - b.before) - (a.now - a.before));
  }
  const curT = totalsFor(d.transactions, cur);
  const dim = F.daysInMonth(cur);
  const pace = [];
  if (dayOfMonth >= 8) {
    for (const [c, v] of Object.entries(curT.byCat)) {
      if (EMI_CATS.has(c) || !catAvg[c]) continue;
      const projected = (v / dayOfMonth) * dim;
      if (projected > catAvg[c] * 1.3 && projected - catAvg[c] >= 1000) pace.push({ category: c, soFar: v, projected, usual: catAvg[c] });
    }
  }
  const overBudget = Object.entries(d.budgets || {}).map(([c, limit]) => {
    const spent = curT.byCat[c] || 0;
    const projected = dayOfMonth >= 5 ? (spent / dayOfMonth) * dim : spent;
    return { category: c, limit, spent, projected, over: spent > limit, willOver: !(spent > limit) && projected > limit * 1.05 };
  }).filter((b) => b.over || b.willOver);
  const subscriptions = rules
    .filter((r) => r.active && r.type === 'expense' && !r.link && !EMI_CATS.has(r.category) && r.category !== 'Rent' && (!r.end || r.end >= today))
    .map((r) => ({ name: r.name, amount: r.amount, freq: r.freq || 1, monthly: r.amount / (r.freq || 1) }))
    .sort((a, b) => b.monthly - a.monthly);
  const subsMonthly = subscriptions.reduce((s, x) => s + x.monthly, 0);
  const lastMk = hist[0] || cur;
  const bigOnes = d.transactions
    .filter((t) => t.type === 'expense' && !t.ruleId && !EMI_CATS.has(t.category) && (t.date.startsWith(cur) || t.date.startsWith(lastMk)) && t.amount >= 2000)
    .sort((a, b) => b.amount - a.amount).slice(0, 3);

  // ---- Health score (weights re-normalised over the parts that apply)
  const parts = [
    { key: 'savings', label: 'Savings rate', w: 30, s: clamp01(savingsRate / T.savings) },
    { key: 'emi', label: 'EMI burden', w: 25, s: emi ? clamp01((0.5 - emiRatio) / (0.5 - T.emiOk)) : 1 },
    { key: 'ef', label: 'Emergency fund', w: 20, s: essentials > 0 ? clamp01(efMonths / T.efMonths) : 0 },
  ];
  const budgets = Object.keys(d.budgets || {});
  if (budgets.length) parts.push({ key: 'budget', label: 'Budgets kept', w: 10, s: clamp01(1 - overBudget.filter((b) => b.over).length / budgets.length) });
  const datedGoals = goals.filter((g) => g.hasDate && !g.isEmergency);
  if (datedGoals.length) parts.push({ key: 'goals', label: 'Goals on track', w: 15, s: datedGoals.filter((g) => g.onTrack).length / datedGoals.length });
  const wsum = parts.reduce((s, p) => s + p.w, 0);
  const score = Math.round(parts.reduce((s, p) => s + p.w * p.s, 0) / wsum * 100);
  const grade = score >= 80 ? 'Excellent' : score >= 60 ? 'Good' : score >= 40 ? 'Needs attention' : 'At risk';

  // ---- Suggested monthly allocation of the money left after needs, EMIs and (trimmed) wants.
  // Emergency fund gets up to half while it is short; goals get what they need; then the
  // remainder tops up the emergency fund (if still short) or goes to investments.
  const wantsSuggested = Math.max(0, wants - cuts.reduce((s, c) => s + c.saves, 0));
  const avail = Math.max(0, income - needs - emi - wantsSuggested);
  const efGap = Math.max(0, efTarget - efSaved);
  let efMonthly = efGap > 0 ? Math.min(efGap / 12, avail * 0.5) : 0;
  const goalsNeed = goals.filter((g) => !g.done && !g.isEmergency && g.need).reduce((s, g) => s + g.need, 0);
  const goalsMonthly = Math.min(goalsNeed, avail - efMonthly);
  let investMonthly = avail - efMonthly - goalsMonthly;
  if (efGap > 0) { efMonthly += investMonthly; investMonthly = 0; }
  const allocation = [
    { label: 'Needs', now: needs, suggested: needs },
    { label: 'EMIs', now: emi, suggested: emi },
    { label: 'Wants', now: wants, suggested: wantsSuggested },
    { label: 'Emergency fund', now: null, suggested: r100(efMonthly) },
    { label: 'Goals', now: null, suggested: r100(goalsMonthly) },
    { label: 'Investments (SIP etc.)', now: null, suggested: r100(investMonthly) },
  ];

  // ---- Prioritised action plan
  const actions = [];
  const add = (level, title, detail, extra = {}) => actions.push({ level, title, detail, ...extra });
  if (free < 0) {
    add('high', 'You are spending more than you earn', `On average you spend ${fmt(-free)} a month more than your income. Cut the items below first.`);
  }
  if (emiRatio > T.emiMax) {
    add('high', `EMIs take ${pctTxt(emiRatio)} of your income`, `That is above the safe 40% limit. Avoid any new loan, and put spare money towards prepaying ${loanAdvice[0]?.name || 'your costliest loan'} first.`);
  } else if (emiRatio > T.emiOk) {
    add('medium', `EMIs take ${pctTxt(emiRatio)} of your income`, 'Stretched but manageable (30–40%). Think twice before taking another loan.');
  }
  if (essentials > 0 && efGap > 0) {
    const monthly = r100(efMonthly);
    const when = monthly > 0 ? `Putting aside ${fmt(monthly)} a month gets you there in about ${monthsTxt(Math.ceil(efGap / monthly))}.` : 'Free up money from wants first (see below).';
    add(efMonths < 3 ? 'high' : 'medium', efGoals.length ? `Top up your emergency fund (${efMonths.toFixed(1)} of 6 months)` : 'Start an emergency fund',
      `Aim for ${fmt(efTarget)} (6 months of essentials). ${when}${efGoals.length ? '' : ' Create a goal called "Emergency fund" so FinTrack can track it.'}`,
      { createEmergency: efGoals.length ? null : { target: efTarget, monthly } });
  }
  if (cuts.length) {
    const total = cuts.reduce((s, c) => s + c.saves, 0);
    add(savingsRate < 0.1 ? 'high' : 'medium', `Free up ${fmt(total)} a month from wants`,
      cuts.map((c) => `${c.category}: ${fmt(c.now)} → ${fmt(c.suggested)}`).join(' · '), { applyBudgets: cuts });
  }
  for (const g of goals.filter((x) => x.hasDate && !x.onTrack && !x.done && !x.isEmergency)) {
    add('medium', `${g.name} is behind schedule`, `Save ${fmt(r100(g.need))} a month to reach ${fmt(g.target)} on time (now ${fmt(r100(g.pace))}/month).`);
  }
  for (const g of goals.filter((x) => !x.hasDate && !x.done && !x.isEmergency)) {
    add('low', `Give "${g.name}" a target date`, 'With a date, FinTrack can tell you how much to set aside each month.');
  }
  // Prepaying only makes sense once there is a safety buffer (emergency fund at least half built).
  const buffered = efTarget > 0 && efSaved >= efTarget * 0.5;
  const topLoan = loanAdvice[0];
  if (topLoan && buffered && unallocated > 0 && topLoan.verdict !== 'invest') {
    add(topLoan.verdict === 'prepay' ? 'medium' : 'low', `Prepay ${topLoan.name} (${topLoan.rate}%)`,
      `A one-time ${fmt(topLoan.lump.amount)} prepayment saves about ${fmt(topLoan.lump.saves)} in interest and ends it ${monthsTxt(topLoan.lump.monthsCut)} early.`);
  }
  const longLoan = loanAdvice.filter((l) => l.monthsLeft >= 60 && l.extraEmi.saves > 10000).sort((a, b) => b.extraEmi.saves - a.extraEmi.saves)[0];
  if (longLoan && buffered) {
    add('low', `Pay one extra EMI a year on ${longLoan.name}`,
      `About ${fmt(longLoan.emi)} extra once a year saves roughly ${fmt(longLoan.extraEmi.saves)} in interest and closes it ${monthsTxt(longLoan.extraEmi.monthsCut)} sooner.`);
  }
  if (savingsRate >= T.savings && efSaved >= efTarget && unallocated > 1000) {
    add('low', `Invest your spare ${fmt(r100(unallocated))} a month`, 'Your basics are covered. Put idle money to work, e.g. start or increase a SIP.');
  }
  const sips = d.investments.filter((i) => i.type === 'SIP' && (!i.endDate || i.endDate >= today));
  if (sips.length && savingsRate >= 0.15) {
    const total = sips.reduce((s, i) => s + i.amount, 0);
    add('low', 'Step up your SIPs by 10% each year', `${fmt(total)} → ${fmt(r100(total * 1.1))} a month. Small yearly increases make a big difference over 10+ years.`);
  }
  if (!actions.length) add('good', 'You are in great shape', 'Spending, EMIs and savings are all within healthy limits. Keep it up!');
  const order = { high: 0, medium: 1, low: 2, good: 3 };
  actions.sort((a, b) => order[a.level] - order[b.level]);

  return {
    empty: false, basis, months: n, partial: !hist.length, income, needs, wants, emi, invested, free, unallocated, savingsRate, emiRatio,
    split, cuts, essentials, efTarget, efSaved, efMonths, hasEfGoal: efGoals.length > 0, goals, loans: loanAdvice, capacityEmi,
    capacityLoan5y: loanForEmi(capacityEmi, 9, 60), rising, pace, overBudget, subscriptions, subsMonthly, bigOnes,
    score, grade, parts, actions, allocation,
  };
}

// Plain formatting for text built inside the analysis (the UI formats tables itself).
let fmt = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;
export function setFormatter(f) { fmt = f; }
const pctTxt = (x) => `${Math.round(x * 100)}%`;
const monthsTxt = (m) => (m >= 24 ? `${(m / 12).toFixed(1)} years` : `${m} month${m === 1 ? '' : 's'}`);
