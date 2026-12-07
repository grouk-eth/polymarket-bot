// Research batch 2 on gold, written down BEFORE any result, never tuned afterwards. Families NOT tried before:
//   ov_long / ov_short : enter ~22:00 UTC Mon-Thu, hold to ~07:00 UTC (overnight drift), stop 3 ATR(H1), no target
//   rsi2_long / rsi2_short : H1 RSI(2) < 10 with close > SMA200 (short: RSI(2) > 90 and close < SMA200), stop 2 ATR, target 1.5 ATR, 24 h time stop
//   squeeze : H1 Bollinger(20,2) bandwidth in the lowest 20% of its last 100 values, then close outside the band; stop 1.5 ATR, target 3 ATR
//   pdbrk   : first H1 close beyond the previous UTC day's high/low between 07-17 UTC, one per day; stop 1.5 ATR, target 3 ATR
//   pdfade  : H1 bar wicks beyond the previous day's high/low but closes back inside -> trade the other way; stop beyond the wick, target 2R
//   pull4h  : H4, SMA50 vs SMA200 trend, close crosses back over EMA20 in trend direction; stop 2 ATR, target 3 ATR
//   inside  : previous day was an inside day; first H1 close beyond yesterday's high/low 07-17 UTC; stop 1.5 ATR, target 3 ATR
// CONTROLS (3 seeds each): random side/random time with the SAME stop/target geometry (g1 = 2/1.5 ATR, g2 = 1.5/3, g3 = H4 2/3), and
//   ov controls = same night entry with a random side.
// Selection = first 18 months: n>=30, PF>1.1, t>3.0 (stricter, 9 tests), hold-out = last 6 months ret>0 and PF>1,
// and the selection return must beat every control of its geometry. XAUUSD, Dukascopy 1-minute bars, costs zero / raw.
// Writes data/rrfam-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');

class Atr { constructor(n) { this.n = n; this.v = null; this.pc = null; this.k = 0; }
  push(b) { const tr = this.pc == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - this.pc), Math.abs(b.l - this.pc)); this.pc = b.c; this.k++; this.v = this.v == null ? tr : this.v + (tr - this.v) / this.n; return this.k >= this.n ? this.v : null; } }
const sma = (a, n) => a.length < n ? null : a.slice(-n).reduce((x, y) => x + y, 0) / n;
class Ema { constructor(n) { this.k = 2 / (n + 1); this.v = null; } push(x) { this.v = this.v == null ? x : this.v + this.k * (x - this.v); return this.v; } }
class Rsi { constructor(n) { this.n = n; this.u = null; this.d = null; this.p = null; this.c = 0; }
  push(x) { if (this.p == null) { this.p = x; return null; } const ch = x - this.p; this.p = x; const u = Math.max(ch, 0), d = Math.max(-ch, 0);
    this.u = this.u == null ? u : (this.u * (this.n - 1) + u) / this.n; this.d = this.d == null ? d : (this.d * (this.n - 1) + d) / this.n; this.c++;
    return this.c < 20 ? null : this.d === 0 ? 100 : 100 - 100 / (1 + this.u / this.d); } }
const DAY = 864e5;
const lcg = (s) => { let r = s; return () => { r = (r * 16807) % 2147483647; return r / 2147483647; }; };
const geo = (side, c, atr, sl, tp) => ({ side, sl: side === 'buy' ? c - sl * atr : c + sl * atr, tp: side === 'buy' ? c + tp * atr : c - tp * atr });

function dayTracker() { let d = null, hi = -Infinity, lo = Infinity, pH = null, pL = null, ppH = null, ppL = null, sigDay = null;
  return { upd(b) { const dd = Math.floor(b.t / DAY); if (dd !== d) { if (d !== null) { ppH = pH; ppL = pL; pH = hi; pL = lo; } d = dd; hi = -Infinity; lo = Infinity; }
    hi = Math.max(hi, b.h); lo = Math.min(lo, b.l); return { d: dd, pH, pL, ppH, ppL }; }, once(dd) { if (sigDay === dd) return false; sigDay = dd; return true; } }; }

const mk = {
  ov: (side) => () => { const atr = new Atr(14); let last = null; return { tf: 60, onBar(b) { const a = atr.push(b); const t = new Date(b.t); const h = t.getUTCHours(), wd = t.getUTCDay(); const d = Math.floor(b.t / DAY);
    if (!a || h !== 21 || wd < 1 || wd > 4 || last === d) return null; last = d; const s = geo(side, b.c, a, 3, 20); return { ...s, maxBars: 540, maxCostFrac: 0.25 }; } }; },
  ovc: (seed) => () => { const atr = new Atr(14); const rnd = lcg(seed); let last = null; return { tf: 60, onBar(b) { const a = atr.push(b); const t = new Date(b.t); const h = t.getUTCHours(), wd = t.getUTCDay(); const d = Math.floor(b.t / DAY);
    if (!a || h !== 21 || wd < 1 || wd > 4 || last === d) return null; last = d; const s = geo(rnd() < 0.5 ? 'buy' : 'sell', b.c, a, 3, 20); return { ...s, maxBars: 540, maxCostFrac: 0.25 }; } }; },
  rsi2: (side) => () => { const atr = new Atr(14), rsi = new Rsi(2); const C = []; let cool = 0; return { tf: 60, onBar(b) { const a = atr.push(b), r = rsi.push(b.c); C.push(b.c); if (C.length > 260) C.shift(); if (cool > 0) cool--;
    const m = sma(C, 200); if (!a || r == null || m == null || cool) return null;
    if (side === 'buy' && r < 10 && b.c > m) { cool = 6; return { ...geo('buy', b.c, a, 2, 1.5), maxBars: 1440, maxCostFrac: 0.25 }; }
    if (side === 'sell' && r > 90 && b.c < m) { cool = 6; return { ...geo('sell', b.c, a, 2, 1.5), maxBars: 1440, maxCostFrac: 0.25 }; } return null; } }; },
  squeeze: () => () => { const atr = new Atr(14); const C = [], BW = []; let cool = 0; return { tf: 60, onBar(b) { const a = atr.push(b); C.push(b.c); if (C.length > 40) C.shift(); if (cool > 0) cool--; if (C.length < 20 || !a) return null;
    const w = C.slice(-20), m = w.reduce((x, y) => x + y, 0) / 20, sd = Math.sqrt(w.reduce((x, y) => x + (y - m) ** 2, 0) / 20), bw = 4 * sd / m; const prev = BW.slice(-100); BW.push(bw); if (BW.length > 120) BW.shift();
    if (prev.length < 100 || cool) return null; const sorted = [...prev].sort((x, y) => x - y); const q = sorted[19]; const pm = prev.length && BW.length >= 2 ? BW[BW.length - 2] : null;
    if (pm == null || pm > q) return null; const up = m + 2 * sd, dn = m - 2 * sd;
    if (b.c > up) { cool = 12; return { ...geo('buy', b.c, a, 1.5, 3), maxBars: 2880, maxCostFrac: 0.25 }; }
    if (b.c < dn) { cool = 12; return { ...geo('sell', b.c, a, 1.5, 3), maxBars: 2880, maxCostFrac: 0.25 }; } return null; } }; },
  pdbrk: () => () => { const atr = new Atr(14), dt = dayTracker(); return { tf: 60, onBar(b) { const a = atr.push(b); const x = dt.upd(b); const h = new Date(b.t).getUTCHours(); if (!a || x.pH == null || h < 7 || h >= 17) return null;
    let side = null; if (b.c > x.pH) side = 'buy'; else if (b.c < x.pL) side = 'sell'; if (!side || !dt.once(x.d)) return null; return { ...geo(side, b.c, a, 1.5, 3), maxBars: 1440, maxCostFrac: 0.25 }; } }; },
  pdfade: () => () => { const atr = new Atr(14), dt = dayTracker(); return { tf: 60, onBar(b) { const a = atr.push(b); const x = dt.upd(b); const h = new Date(b.t).getUTCHours(); if (!a || x.pH == null || h < 7 || h >= 17) return null;
    let side = null, sl; if (b.h > x.pH && b.c < x.pH) { side = 'sell'; sl = b.h + 0.1 * a; } else if (b.l < x.pL && b.c > x.pL) { side = 'buy'; sl = b.l - 0.1 * a; }
    if (!side) return null; const R = Math.abs(b.c - sl); if (R < 0.3 * a || R > 3 * a || !dt.once(x.d)) return null;
    return { side, sl, tp: side === 'buy' ? b.c + 2 * R : b.c - 2 * R, maxBars: 1440, maxCostFrac: 0.25 }; } }; },
  pull4h: () => () => { const atr = new Atr(14), e = new Ema(20); const C = []; let pe = null, pc = null, cool = 0; return { tf: 240, onBar(b) { const a = atr.push(b); C.push(b.c); if (C.length > 260) C.shift(); const ev = e.push(b.c); if (cool > 0) cool--;
    const s50 = sma(C, 50), s200 = sma(C, 200); const oe = pe, oc = pc; pe = ev; pc = b.c; if (!a || s200 == null || oe == null || cool) return null;
    if (s50 > s200 && oc < oe && b.c > ev) { cool = 6; return { ...geo('buy', b.c, a, 2, 3), maxBars: 4320, maxCostFrac: 0.25 }; }
    if (s50 < s200 && oc > oe && b.c < ev) { cool = 6; return { ...geo('sell', b.c, a, 2, 3), maxBars: 4320, maxCostFrac: 0.25 }; } return null; } }; },
  inside: () => () => { const atr = new Atr(14), dt = dayTracker(); return { tf: 60, onBar(b) { const a = atr.push(b); const x = dt.upd(b); const h = new Date(b.t).getUTCHours(); if (!a || x.ppH == null || h < 7 || h >= 17) return null;
    if (!(x.pH < x.ppH && x.pL > x.ppL)) return null; let side = null; if (b.c > x.pH) side = 'buy'; else if (b.c < x.pL) side = 'sell'; if (!side || !dt.once(x.d)) return null;
    return { ...geo(side, b.c, a, 1.5, 3), maxBars: 1440, maxCostFrac: 0.25 }; } }; },
  rnd: (tf, sl, tp, p, seed) => () => { const atr = new Atr(14); const rnd = lcg(seed); return { tf, onBar(b) { const a = atr.push(b); if (!a || rnd() > p) return null; return { ...geo(rnd() < 0.5 ? 'buy' : 'sell', b.c, a, sl, tp), maxBars: tf === 240 ? 4320 : 1440, maxCostFrac: 0.25 }; } }; },
};
const TESTS = [
  { id: 'ov_long', grp: 'ovc', type: 'real', make: mk.ov('buy') }, { id: 'ov_short', grp: 'ovc', type: 'real', make: mk.ov('sell') },
  { id: 'rsi2_long', grp: 'g1', type: 'real', make: mk.rsi2('buy') }, { id: 'rsi2_short', grp: 'g1', type: 'real', make: mk.rsi2('sell') },
  { id: 'squeeze', grp: 'g2', type: 'real', make: mk.squeeze() }, { id: 'pdbrk', grp: 'g2', type: 'real', make: mk.pdbrk() },
  { id: 'pdfade', grp: 'g2', type: 'real', make: mk.pdfade() }, { id: 'inside', grp: 'g2', type: 'real', make: mk.inside() },
  { id: 'pull4h', grp: 'g3', type: 'real', make: mk.pull4h() },
];
for (let s = 1; s <= 3; s++) {
  TESTS.push({ id: `ovc_${s}`, grp: 'ovc', type: 'control', make: mk.ovc(1000 + s * 7919) });
  TESTS.push({ id: `g1_${s}`, grp: 'g1', type: 'control', make: mk.rnd(60, 2, 1.5, 0.02, 2000 + s * 6007) });
  TESTS.push({ id: `g2_${s}`, grp: 'g2', type: 'control', make: mk.rnd(60, 1.5, 3, 0.02, 3000 + s * 5003) });
  TESTS.push({ id: `g3_${s}`, grp: 'g3', type: 'control', make: mk.rnd(240, 2, 3, 0.04, 4000 + s * 4001) });
}
module.exports = { TESTS, mk };

if (require.main === module) (async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics, COSTS } = require('./lib/engine');
  COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((q) => [q, { spread: 0, comm: 0 }]));
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrfam-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  for (const t of TESTS) S.ALLX[t.id] = t.make; const names = TESTS.map((t) => t.id);
  async function run(costs, days, split) {
    const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
    for (const [i, d] of days.entries()) { try { for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); } catch {} if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length }); }
    const out = {};
    for (const t of TESTS) {
      const tr = e.trades.filter((x) => x.strategy === t.id); const side = (q) => tr.filter((x) => x.side === q).reduce((a, x) => a + x.pnl, 0) / 1e4 * 100;
      const A = metrics(tr, 1e4), I = metrics(tr.filter((x) => x.t1 < split), 1e4), O = metrics(tr.filter((x) => x.t1 >= split), 1e4);
      const byYear = {}; for (const y of [...new Set(tr.map((x) => new Date(x.t1).getUTCFullYear()))]) byYear[y] = metrics(tr.filter((x) => new Date(x.t1).getUTCFullYear() === y), 1e4).retPct;
      out[t.id] = { grp: t.grp, type: t.type, n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct,
        selN: I.trades, selRet: I.retPct, selPf: I.pf, selT: I.tStat, holdN: O.trades, holdRet: O.retPct, holdPf: O.pf, longRet: side('buy'), shortRet: side('sell'), byYear };
    }
    for (const t of TESTS) if (t.type === 'real') { const r = out[t.id]; const ctl = TESTS.filter((c) => c.type === 'control' && c.grp === t.grp).map((c) => out[c.id].selRet); r.beatsControls = r.selRet > Math.max(...ctl);
      r.pass = r.selN >= 30 && r.selPf > 1.1 && r.selT > 3 && r.holdRet > 0 && r.holdPf > 1 && r.beatsControls; }
    return out;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.75; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), split, tests: TESTS.length, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrfam-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
