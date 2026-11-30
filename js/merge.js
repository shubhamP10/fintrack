// Change tracking and two-way merge for sync between devices.
// Every record carries `u` (last-changed time, ms). Deletions leave a tombstone in
// `deleted` ({id: ms}). Settings, categories and budgets share one stamp `su`.

export const COLLS = ['transactions', 'recurring', 'loans', 'investments', 'goals'];
const TOMBSTONE_TTL = 180 * 86400000;
const SETTINGS_KEY = '$settings';

const recJson = (r) => {
  const { u, ...rest } = r; // eslint-disable-line no-unused-vars
  return JSON.stringify(rest);
};
const settingsJson = (d) => JSON.stringify([d.settings, d.categories, d.budgets]);

// Snapshot of what each record looked like when last stamped.
export function buildIndex(d) {
  const index = new Map();
  for (const c of COLLS) for (const r of d[c]) index.set(r.id, recJson(r));
  index.set(SETTINGS_KEY, settingsJson(d));
  return index;
}

// Marks new/changed records with the current time and records deletions.
export function stamp(d, index) {
  const now = Date.now();
  const seen = new Set();
  for (const c of COLLS) {
    for (const r of d[c]) {
      seen.add(r.id);
      const j = recJson(r);
      if (index.get(r.id) !== j) { r.u = now; index.set(r.id, j); }
    }
  }
  for (const id of [...index.keys()]) {
    if (id !== SETTINGS_KEY && !seen.has(id)) { d.deleted[id] = now; index.delete(id); }
  }
  const sj = settingsJson(d);
  if (index.get(SETTINGS_KEY) !== sj) { d.su = now; index.set(SETTINGS_KEY, sj); }
  for (const [id, t] of Object.entries(d.deleted)) if (now - t > TOMBSTONE_TTL) delete d.deleted[id];
}

// Record-level merge: newest version of each record wins; tombstones newer than a record remove it.
export function mergeData(a, b) {
  const base = (b.su || 0) >= (a.su || 0) ? b : a;
  const out = structuredClone(base);
  const deleted = { ...a.deleted };
  for (const [id, t] of Object.entries(b.deleted)) deleted[id] = Math.max(deleted[id] || 0, t);
  for (const c of COLLS) {
    const map = new Map();
    for (const r of [...a[c], ...b[c]]) {
      const cur = map.get(r.id);
      if (!cur || (r.u || 0) > (cur.u || 0)) map.set(r.id, r);
    }
    out[c] = structuredClone([...map.values()].filter((r) => !((deleted[r.id] || 0) >= (r.u || 0) && deleted[r.id])));
  }
  out.deleted = deleted;
  out.su = Math.max(a.su || 0, b.su || 0);
  return out;
}

const canon = (d) => {
  const o = { ...d };
  for (const c of COLLS) o[c] = [...d[c]].sort((x, y) => (x.id < y.id ? -1 : 1));
  o.deleted = Object.fromEntries(Object.entries(d.deleted).sort());
  return JSON.stringify(o);
};
export const sameData = (a, b) => canon(a) === canon(b);
