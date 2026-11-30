// SVG / HTML charts built with DOM APIs (no chart library).
import { h, s, clear } from './ui.js';
import { niceMax } from './finance.js';

const SERIES = [
  { key: 'income', label: 'Money in', cls: 's1' },
  { key: 'expense', label: 'Spent', cls: 's2' },
  { key: 'saving', label: 'Saved & invested', cls: 's3' },
];

function barPath(x, y, w, ht, r) {
  r = Math.min(r, ht, w / 2);
  return `M${x},${y + ht}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + ht}Z`;
}

// Grouped bars: income / spent / saved per month. rows: [{label, income, expense, saving}]
// width = rendered pixel width, so text stays 12px instead of shrinking with the viewBox.
export function cashFlowChart(rows, money, compact, width = 640) {
  const W = Math.round(Math.max(280, Math.min(720, width)));
  const H = W < 420 ? 200 : 250, m = { t: 12, r: 4, b: 26, l: 50 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const max = niceMax(Math.max(1, ...rows.flatMap((r) => SERIES.map((x) => r[x.key]))));
  const gw = iw / rows.length;
  const bw = Math.max(6, Math.min(22, (gw - 18) / 3));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': 'Money in, spent and saved per month' });

  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const y = m.t + ih - f * ih;
    svg.append(
      s('line', { x1: m.l, x2: W - m.r, y1: y, y2: y, class: f === 0 ? 'axis' : 'grid' }),
      s('text', { x: m.l - 8, y: y + 4, class: 'tick', 'text-anchor': 'end' }, compact(f * max)));
  }

  const wrap = h('div', { class: 'chart-wrap' });
  const tip = h('div', { class: 'tip', hidden: true });

  rows.forEach((r, i) => {
    const gx = m.l + i * gw + (gw - (bw * 3 + 4)) / 2;
    SERIES.forEach((ser, j) => {
      const bh = (r[ser.key] / max) * ih;
      if (bh > 0.5) svg.append(s('path', { d: barPath(gx + j * (bw + 2), m.t + ih - bh, bw, bh, 4), class: `bar ${ser.cls}` }));
    });
    svg.append(s('text', { x: m.l + i * gw + gw / 2, y: H - 8, class: 'tick', 'text-anchor': 'middle' }, r.label));
    // Hit target covers the whole month column, larger than the bars themselves.
    const hit = s('rect', { x: m.l + i * gw, y: m.t, width: gw, height: ih, class: 'hit', tabindex: 0, 'aria-label': `${r.label}: in ${money(r.income)}, spent ${money(r.expense)}, saved ${money(r.saving)}` });
    const show = () => {
      clear(tip).append(
        h('strong', null, r.label),
        ...SERIES.map((ser) => h('div', { class: 'tip-row' }, h('span', { class: `key ${ser.cls}` }), h('span', null, ser.label), h('span', { class: 'num' }, money(r[ser.key])))));
      tip.hidden = false;
      const box = wrap.getBoundingClientRect();
      const hb = hit.getBoundingClientRect();
      const tw = tip.offsetWidth;
      let left = hb.left - box.left + hb.width / 2 - tw / 2;
      left = Math.max(0, Math.min(box.width - tw, left));
      tip.style.left = `${left}px`;
      tip.style.top = '0px';
      hit.classList.add('on');
    };
    const hide = () => { tip.hidden = true; hit.classList.remove('on'); };
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('pointerleave', hide);
    hit.addEventListener('focus', show);
    hit.addEventListener('blur', hide);
    svg.append(hit);
  });

  const legend = h('div', { class: 'legend' }, SERIES.map((ser) => h('span', null, h('span', { class: `key ${ser.cls}` }), ser.label)));
  wrap.append(svg, tip);
  return h('div', null, legend, wrap);
}

// Horizontal bars, one hue, values labelled directly. items: [{label, value, budget?}]
export function categoryBars(items, money) {
  if (!items.length) return h('p', { class: 'muted' }, 'No spending recorded for this month.');
  const max = Math.max(...items.map((i) => Math.max(i.value, i.budget || 0)));
  return h('div', { class: 'hbars' }, items.map((it) => {
    const fill = h('span', { class: 'hbar-fill' });
    fill.style.width = `${(it.value / max) * 100}%`;
    let marker = null;
    if (it.budget) {
      marker = h('span', { class: 'hbar-budget', title: `Budget ${money(it.budget)}` });
      marker.style.left = `${(it.budget / max) * 100}%`;
    }
    return h('div', { class: 'hbar' },
      h('span', { class: 'hbar-label' }, it.label),
      h('span', { class: 'hbar-track' }, fill, marker),
      h('span', { class: 'hbar-val num' }, money(it.value)));
  }));
}
