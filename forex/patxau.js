// Research: every common candlestick and chart pattern on gold, each tried once, rules written down BEFORE any result.
// 12 candlestick families + 5 chart-pattern families, on 15- and 60-minute bars = 34 tests, plus 10 RANDOM-entry controls with the exact same exits and costs.
// The controls show how good "random" looks by luck alone, so a pattern only counts if it clearly beats them.
// Exits for every test: stop 1.5 ATR14, target 3 ATR14 (1:2), time stop 48 bars, entries 07-17 UTC, one position at a time, 3-bar cooldown, skipped when costs > 25% of the stop.
// Selection window = first 18 months (needs 30+ trades, PF > 1.1, t > 2.5 because 34 tests are run). Hold-out = last 6 months, never used to choose, must also be positive.
// XAUUSD only, Dukascopy 1-minute bars, costs zero / raw. Writes data/rrpat-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');

class Atr { constructor(n) { this.n = n; this.v = null; this.pc = null; this.k = 0; }
  push(b) { const tr = this.pc == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - this.pc), Math.abs(b.l - this.pc)); this.pc = b.c; this.k++; this.v = this.v == null ? tr : this.v + (tr - this.v) / this.n; return this.k >= this.n ? this.v : null; } }
const body = (b) => Math.abs(b.c - b.o), rng = (b) => b.h - b.l, up = (b) => b.c > b.o, dn = (b) => b.c < b.o;
const BUY = 'buy', SELL = 'sell';

// ---- candlestick families: f(H, a) with H = closed bars (newest last), a = ATR14; returns 'buy' | 'sell' | null ----
const CANDLE = {
  engulfing(H, a) { const [p, c] = H.slice(-2); if (body(c) < 0.5 * a || body(c) < body(p)) return null;
    if (dn(p) && up(c) && c.c >= p.o && c.o <= p.c) return BUY; if (up(p) && dn(c) && c.c <= p.o && c.o >= p.c) return SELL; return null; },
  harami(H, a) { const [p, c] = H.slice(-2); if (body(p) < 0.8 * a) return null; const hi = Math.max(p.o, p.c), lo = Math.min(p.o, p.c);
    if (Math.max(c.o, c.c) > hi || Math.min(c.o, c.c) < lo || body(c) >= body(p)) return null; if (dn(p) && up(c)) return BUY; if (up(p) && dn(c)) return SELL; return null; },
  pin(H, a) { const c = H[H.length - 1], r = rng(c); if (r < 0.8 * a || r === 0) return null; const lw = Math.min(c.o, c.c) - c.l, uw = c.h - Math.max(c.o, c.c), bd = body(c);
    if (lw >= 2 * bd && lw >= 0.6 * r && (c.c - c.l) / r >= 0.66) return BUY; if (uw >= 2 * bd && uw >= 0.6 * r && (c.h - c.c) / r >= 0.66) return SELL; return null; },
  star(H, a) { const [x, m, c] = H.slice(-3); if (body(x) < 0.8 * a || body(m) > 0.3 * body(x)) return null; const mid = (x.o + x.c) / 2;
    if (dn(x) && up(c) && c.c > mid && m.l < x.l + 0.5 * body(x)) return BUY; if (up(x) && dn(c) && c.c < mid && m.h > x.h - 0.5 * body(x)) return SELL; return null; },
  soldiers(H, a) { const t = H.slice(-3); if (t.some((b) => body(b) < 0.5 * a || rng(b) === 0)) return null;
    if (t.every((b) => up(b) && (b.h - b.c) / rng(b) <= 0.3) && t[1].c > t[0].c && t[2].c > t[1].c) return BUY;
    if (t.every((b) => dn(b) && (b.c - b.l) / rng(b) <= 0.3) && t[1].c < t[0].c && t[2].c < t[1].c) return SELL; return null; },
  piercing(H, a) { const [p, c] = H.slice(-2); if (body(p) < 0.8 * a) return null; const mid = (p.o + p.c) / 2;
    if (dn(p) && up(c) && c.o <= p.c && c.c > mid && c.c < p.o) return BUY; if (up(p) && dn(c) && c.o >= p.c && c.c < mid && c.c > p.o) return SELL; return null; },
  tweezer(H, a) { const [p, c] = H.slice(-2); if (rng(p) < 0.5 * a || rng(c) < 0.5 * a) return null;
    if (Math.abs(p.l - c.l) <= 0.1 * a && dn(p) && up(c)) return BUY; if (Math.abs(p.h - c.h) <= 0.1 * a && up(p) && dn(c)) return SELL; return null; },
  insidebar(H) { const [m, i, c] = H.slice(-3); if (!(i.h < m.h && i.l > m.l)) return null; if (c.c > m.h) return BUY; if (c.c < m.l) return SELL; return null; },
  outsidebar(H, a) { const [p, c] = H.slice(-2); const r = rng(c); if (r < 1.2 * a || !(c.h > p.h && c.l < p.l)) return null;
    if (up(c) && (c.h - c.c) / r <= 0.25) return BUY; if (dn(c) && (c.c - c.l) / r <= 0.25) return SELL; return null; },
  marubozu(H, a) { const c = H[H.length - 1]; if (rng(c) === 0 || body(c) < 1.2 * a || body(c) / rng(c) < 0.9) return null; return up(c) ? BUY : SELL; },
  doji(H, a) { const c = H[H.length - 1], t = H.slice(-4, -1); if (rng(c) < 0.8 * a || body(c) > 0.1 * rng(c)) return null;
    if (t[1].c < t[0].c && t[2].c < t[1].c) return BUY; if (t[1].c > t[0].c && t[2].c > t[1].c) return SELL; return null; },
  threeinside(H, a) { const [x, i, c] = H.slice(-3); if (body(x) < 0.8 * a) return null; const hi = Math.max(x.o, x.c), lo = Math.min(x.o, x.c);
    if (Math.max(i.o, i.c) > hi || Math.min(i.o, i.c) < lo) return null; if (dn(x) && up(i) && up(c) && c.c > x.o) return BUY; if (up(x) && dn(i) && dn(c) && c.c < x.o) return SELL; return null; },
};

// ---- chart-pattern families: need swing points ----
function fractals(H, hi, lo, n) { const L = H.length; if (L < 5) return; const i = L - 1, c = H[i - 2], nb = [H[i - 4], H[i - 3], H[i - 1], H[i]];
  if (nb.every((x) => c.h > x.h)) { hi.push({ p: c.h, n: n - 2 }); if (hi.length > 8) hi.shift(); }
  if (nb.every((x) => c.l < x.l)) { lo.push({ p: c.l, n: n - 2 }); if (lo.length > 8) lo.shift(); } }
const between = (H, n, m1, m2) => H.slice(H.length - 1 - (n - m1), H.length - 1 - (n - m2) + 1); // bars numbered m1..m2 (inclusive)
const CHART = {
  doubletb(H, a, S, n) { const c = H[H.length - 1], h = S.hi.slice(-2), l = S.lo.slice(-2);
    if (h.length === 2 && Math.abs(h[0].p - h[1].p) <= 0.5 * a && h[1].n - h[0].n >= 8 && h[1].n - h[0].n <= 40 && n - h[1].n <= 25) { const neck = Math.min(...between(H, n, h[0].n, h[1].n).map((x) => x.l)); if (c.c < neck) return SELL; }
    if (l.length === 2 && Math.abs(l[0].p - l[1].p) <= 0.5 * a && l[1].n - l[0].n >= 8 && l[1].n - l[0].n <= 40 && n - l[1].n <= 25) { const neck = Math.max(...between(H, n, l[0].n, l[1].n).map((x) => x.h)); if (c.c > neck) return BUY; } return null; },
  headshoulders(H, a, S, n) { const c = H[H.length - 1], h = S.hi.slice(-3), l = S.lo.slice(-3);
    if (h.length === 3 && h[1].p > h[0].p + 0.3 * a && h[1].p > h[2].p + 0.3 * a && Math.abs(h[0].p - h[2].p) <= 1.0 * a && h[2].n - h[0].n <= 60 && n - h[2].n <= 20) { const neck = Math.min(...between(H, n, h[0].n, h[2].n).map((x) => x.l)); if (c.c < neck) return SELL; }
    if (l.length === 3 && l[1].p < l[0].p - 0.3 * a && l[1].p < l[2].p - 0.3 * a && Math.abs(l[0].p - l[2].p) <= 1.0 * a && l[2].n - l[0].n <= 60 && n - l[2].n <= 20) { const neck = Math.max(...between(H, n, l[0].n, l[2].n).map((x) => x.h)); if (c.c > neck) return BUY; } return null; },
  triangle(H, a, S) { const c = H[H.length - 1], h = S.hi.slice(-3), l = S.lo.slice(-3);
    if (h.length === 3 && l.length === 3 && Math.max(...h.map((x) => x.p)) - Math.min(...h.map((x) => x.p)) <= 0.3 * a && l[0].p < l[1].p && l[1].p < l[2].p && c.c > Math.max(...h.map((x) => x.p))) return BUY;
    if (h.length === 3 && l.length === 3 && Math.max(...l.map((x) => x.p)) - Math.min(...l.map((x) => x.p)) <= 0.3 * a && h[0].p > h[1].p && h[1].p > h[2].p && c.c < Math.min(...l.map((x) => x.p))) return SELL; return null; },
  rangebreak(H, a) { if (H.length < 22) return null; const c = H[H.length - 1], w = H.slice(-21, -1), hi = Math.max(...w.map((x) => x.h)), lo = Math.min(...w.map((x) => x.l));
    if (hi - lo > 2.5 * a) return null; if (c.c > hi) return BUY; if (c.c < lo) return SELL; return null; },
  flag(H, a) { if (H.length < 16) return null; const c = H[H.length - 1], imp = H.slice(-15, -5), cons = H.slice(-5, -1), mv = imp[imp.length - 1].c - imp[0].o;
    const hi = Math.max(...cons.map((x) => x.h)), lo = Math.min(...cons.map((x) => x.l)); if (hi - lo > 1.5 * a) return null;
    if (mv >= 3 * a && c.c > hi) return BUY; if (mv <= -3 * a && c.c < lo) return SELL; return null; },
};

function make(id, tf, fn, kind, seed) {
  return () => {
    const atr = new Atr(14); const H = []; const S = { hi: [], lo: [] }; let n = 0, cool = 0, k = 0, rs = seed || 1;
    const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; };
    let cur = null;
    return { id, name: id, tf, onBar(b) {
      const a = atr.push(b); n++; H.push(b); if (H.length > 130) H.shift(); if (kind === 'chart') fractals(H, S.hi, S.lo, n); if (cool > 0) cool--;
      const hr = new Date(b.t).getUTCHours(); if (!a || n < 40 || cool > 0 || hr < 7 || hr >= 17) return null;
      const side = kind === 'control' ? (rnd() < 1 / 40 ? (rnd() < 0.5 ? BUY : SELL) : null) : fn(H, a, S, n);
      if (!side) return null; cool = 3;
      return { side, sl: side === BUY ? b.c - 1.5 * a : b.c + 1.5 * a, tp: side === BUY ? b.c + 3 * a : b.c - 3 * a, maxBars: 48 * tf, maxCostFrac: 0.25 };
    } };
  };
}
const TESTS = [];
for (const tf of [15, 60]) {
  for (const [name, fn] of Object.entries(CANDLE)) TESTS.push({ id: `${name}${tf}`, family: name, tf, type: 'candle', make: make(`${name}${tf}`, tf, fn, 'candle') });
  for (const [name, fn] of Object.entries(CHART)) TESTS.push({ id: `${name}${tf}`, family: name, tf, type: 'chart', make: make(`${name}${tf}`, tf, fn, 'chart') });
  for (let s = 1; s <= 5; s++) TESTS.push({ id: `rnd${tf}_${s}`, family: 'random', tf, type: 'control', make: make(`rnd${tf}_${s}`, tf, null, 'control', 1000 + s * 7919 + tf) });
}
module.exports = { TESTS, CANDLE, CHART };

if (require.main === module) (async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics, COSTS } = require('./lib/engine');
  COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((k) => [k, { spread: 0, comm: 0 }]));
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrpat-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  for (const t of TESTS) S.ALLX[t.id] = t.make; const names = TESTS.map((t) => t.id);
  async function run(costs, days, split) {
    const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
    for (const [i, d] of days.entries()) { try { for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); } catch {} if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length }); }
    const out = {};
    for (const t of TESTS) {
      const tr = e.trades.filter((x) => x.strategy === t.id); const side = (s) => tr.filter((x) => x.side === s).reduce((a, x) => a + x.pnl, 0) / 1e4 * 100;
      const A = metrics(tr, 1e4), I = metrics(tr.filter((x) => x.t1 < split), 1e4), O = metrics(tr.filter((x) => x.t1 >= split), 1e4);
      out[t.id] = { family: t.family, tf: t.tf, type: t.type, n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct,
        selN: I.trades, selRet: I.retPct, selPf: I.pf, selT: I.tStat, holdN: O.trades, holdRet: O.retPct, holdPf: O.pf, longRet: side('buy'), shortRet: side('sell'),
        pass: t.type !== 'control' && I.trades >= 30 && I.pf > 1.1 && I.tStat > 2.5 && O.retPct > 0 && O.pf > 1 };
    }
    return out;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.75; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), split, tests: TESTS.length, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrpat-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
