// Research: top-down Smart Money Concepts on gold (the way it is traded by hand), written down BEFORE any result, never tuned afterwards.
//   H1  = bias from market structure: bullish after a close above the latest H1 swing high (BOS up), bearish after a close below the latest swing low.
//   M15 = Fair Value Gap in the direction of the bias (middle bar body >= 1 ATR15), valid 20 M15 bars, dead if price closes beyond its far edge.
//   M5  = entry when price returns into the gap and an M5 bar closes back out of it in the bias direction (rejection candle).
//   'sweep' variants also need a liquidity sweep in the same direction on M15 in the last 20 M15 bars (wick beyond a swing, close back inside).
//   z = stop just beyond the far edge of the gap (+0.1 ATR15), target 2R.   f = fixed stop 30 pips ($3) and target 60 pips ($6) (1:2), as asked.
// Liquid hours only (07-17 UTC), one position at a time, 1 h cooldown, time stop 6 h, skipped when costs would exceed 25% of the stop.
// XAUUSD only, Dukascopy 1-minute bars, 24 months, costs zero / raw. Writes data/rrsmc-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');

class Atr { constructor(n) { this.n = n; this.v = null; this.pc = null; this.k = 0; }
  push(b) { const tr = this.pc == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - this.pc), Math.abs(b.l - this.pc)); this.pc = b.c; this.k++; this.v = this.v == null ? tr : this.v + (tr - this.v) / this.n; return this.k >= this.n ? this.v : null; } }
class Agg { constructor(min) { this.ms = min * 60000; this.cur = null; }
  push(b) { const s = b.t - (b.t % this.ms);
    if (!this.cur || this.cur.t !== s) this.cur = { t: s, o: b.o, h: b.h, l: b.l, c: b.c }; else { this.cur.h = Math.max(this.cur.h, b.h); this.cur.l = Math.min(this.cur.l, b.l); this.cur.c = b.c; }
    return b.t + 60000 === s + this.ms ? { ...this.cur } : null; } }
function fractals(B, hi, lo, n) { // 5-bar fractal at i-2, confirmed once two more bars exist
  const L = B.length; if (L < 5) return; const i = L - 1, c = B[i - 2], nb = [B[i - 4], B[i - 3], B[i - 1], B[i]];
  if (nb.every((x) => c.h > x.h)) { hi.push({ p: c.h, n: n - 2, used: false }); if (hi.length > 8) hi.shift(); }
  if (nb.every((x) => c.l < x.l)) { lo.push({ p: c.l, n: n - 2, used: false }); if (lo.length > 8) lo.shift(); }
}

function makeTD(id, { sweep, fixed }) {
  return () => {
    const a1 = new Agg(60), a15 = new Agg(15), a5 = new Agg(5); const atr15 = new Atr(14), atr5 = new Atr(14);
    const H = [], M = [], hiH = [], loH = [], hiM = [], loM = []; let nH = 0, nM = 0, n5 = 0, bias = 0, zones = [], lastSweep = null, cool = 0, A15 = null, A5 = null;
    const keep = (arr, max) => { if (arr.length > max) arr.shift(); };
    return { id, name: id, tf: 1, onBar(b) {
      let sig = null;
      const h = a1.push(b);
      if (h) { H.push(h); keep(H, 12); nH++; fractals(H, hiH, loH, nH);
        const sh = [...hiH].reverse().find((x) => nH - x.n >= 3), sl = [...loH].reverse().find((x) => nH - x.n >= 3);
        if (sh && h.c > sh.p) bias = 1; else if (sl && h.c < sl.p) bias = -1; }
      const m = a15.push(b);
      if (m) { M.push(m); keep(M, 60); nM++; A15 = atr15.push(m); fractals(M, hiM, loM, nM);
        const i = M.length - 1;
        if (A15 && M.length >= 3) { const x = M[i - 2], mid = M[i - 1];
          if (Math.abs(mid.c - mid.o) >= A15) {
            if (m.l > x.h && mid.c > mid.o) zones.push({ side: 1, lo: x.h, hi: m.l, n: nM });
            else if (m.h < x.l && mid.c < mid.o) zones.push({ side: -1, lo: m.h, hi: x.l, n: nM }); } }
        for (const s of loM) if (!s.used && nM - s.n >= 3 && nM - s.n <= 40 && m.l < s.p && m.c > s.p) { s.used = true; lastSweep = { side: 1, n: nM }; }
        for (const s of hiM) if (!s.used && nM - s.n >= 3 && nM - s.n <= 40 && m.h > s.p && m.c < s.p) { s.used = true; lastSweep = { side: -1, n: nM }; }
        zones = zones.filter((z) => nM - z.n <= 20 && (z.side === 1 ? m.c >= z.lo : m.c <= z.hi)); keep(zones, 6); }
      const f = a5.push(b);
      if (f) { n5++; A5 = atr5.push(f); if (cool > 0) cool--;
        const hr = new Date(f.t).getUTCHours();
        if (bias && A15 && A5 && cool === 0 && hr >= 7 && hr < 17 && (!sweep || (lastSweep && lastSweep.side === bias && nM - lastSweep.n <= 20))) {
          for (let z = zones.length - 1; z >= 0; z--) { const Z = zones[z]; if (Z.side !== bias || nM === Z.n) continue;
            const ok = bias === 1 ? f.l <= Z.hi && f.c > Z.lo && f.c > f.o : f.h >= Z.lo && f.c < Z.hi && f.c < f.o; if (!ok) continue;
            const entry = f.c; let sl, tp;
            if (fixed) { sl = bias === 1 ? entry - 3 : entry + 3; tp = bias === 1 ? entry + 6 : entry - 6; }
            else { sl = bias === 1 ? Z.lo - 0.1 * A15 : Z.hi + 0.1 * A15; const d = Math.abs(entry - sl); if (!(d > 0.3 * A15) || d > 4 * A15) continue; tp = bias === 1 ? entry + 2 * d : entry - 2 * d; }
            zones.splice(z, 1); cool = 12; sig = { side: bias === 1 ? 'buy' : 'sell', sl, tp, maxBars: 360, maxCostFrac: 0.25 }; break; } } }
      return sig;
    } };
  };
}
const V = { tdz: { sweep: false, fixed: false }, tdzs: { sweep: true, fixed: false }, tdf: { sweep: false, fixed: true }, tdfs: { sweep: true, fixed: true } };
module.exports = { makeTD, V };

if (require.main === module) (async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics, COSTS } = require('./lib/engine');
  COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((k) => [k, { spread: 0, comm: 0 }]));
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrsmc-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  for (const [id, v] of Object.entries(V)) S.ALLX[id] = makeTD(id, v);
  const names = Object.keys(V);
  async function run(costs, days, split) {
    const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
    for (const [i, d] of days.entries()) { try { for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); } catch {} if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length }); }
    const out = {};
    for (const id of names) {
      const tr = e.trades.filter((t) => t.strategy === id); const side = (x) => tr.filter((t) => t.side === x).reduce((a, t) => a + t.pnl, 0) / 1e4 * 100;
      const A = metrics(tr, 1e4), I = metrics(tr.filter((t) => t.t1 < split), 1e4), O = metrics(tr.filter((t) => t.t1 >= split), 1e4);
      const byYear = {}; for (const y of [...new Set(tr.map((t) => new Date(t.t1).getUTCFullYear()))]) byYear[y] = metrics(tr.filter((t) => new Date(t.t1).getUTCFullYear() === y), 1e4).retPct;
      out[id] = { n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct, isRet: I.retPct, osRet: O.retPct, nIS: I.trades, nOS: O.trades, longRet: side('buy'), shortRet: side('sell'), longN: tr.filter((t) => t.side === 'buy').length, shortN: tr.filter((t) => t.side === 'sell').length, byYear,
        pass: A.trades >= 30 && A.pf > 1.1 && A.tStat > 2 && I.retPct > 0 && O.retPct > 0 };
    }
    return out;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.6; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), variants: V, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrsmc-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
