// Research: session range breakouts on gold (Asian range, London open 30 min, New York open 30 min), written down BEFORE any result.
// Idea from published practitioner reports (not verified): breakouts of a session's opening range held up better than bounce/scalp rules.
//   asian : range 00:00-07:00 UTC, trade 07:00-12:00 UTC
//   london: range 08:00-08:30 London time (DST aware), trade 08:30-12:00 London
//   ny    : range 08:30-09:00 New York time (DST aware), trade 09:00-12:00 New York
// Entry: the first M5 close beyond the range (above the high = buy, below the low = sell), one trade per day.
// Stop just beyond the opposite end of the range (+0.05 ATR5); target 2R (exit a) or 1R (exit b); 8 h time stop; skipped when the range is
// smaller than 1.5 ATR5 or larger than 15 ATR5, or when costs exceed 25% of the stop.
// CONTROLS (3 per test): the same day, same window, a RANDOM M5 bar and a RANDOM direction, stop = one range size, target 2R/1R of that.
// 6 real tests + 18 controls. Selection = first 18 months (30+ trades, PF > 1.1, t > 2.5), hold-out = last 6 months must also be positive.
// XAUUSD only, Dukascopy 1-minute bars, costs zero / raw (raw = Exness Raw Spread commission). Writes data/rrsess-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');

class Atr { constructor(n) { this.n = n; this.v = null; this.pc = null; this.k = 0; }
  push(b) { const tr = this.pc == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - this.pc), Math.abs(b.l - this.pc)); this.pc = b.c; this.k++; this.v = this.v == null ? tr : this.v + (tr - this.v) / this.n; return this.k >= this.n ? this.v : null; } }
const DAY = 864e5, HR = 36e5;
const lastSunday = (y, mon) => { const d = Date.UTC(y, mon + 1, 0); return d - new Date(d).getUTCDay() * DAY; };
const nthSunday = (y, mon, n) => { const f = Date.UTC(y, mon, 1); return f + ((7 - new Date(f).getUTCDay()) % 7) * DAY + (n - 1) * 7 * DAY; };
const TZ = {
  utc: () => 0,
  london: (t) => { const y = new Date(t).getUTCFullYear(); return t >= lastSunday(y, 2) + HR && t < lastSunday(y, 9) + HR ? HR : 0; },
  ny: (t) => { const y = new Date(t).getUTCFullYear(); return t >= nthSunday(y, 2, 2) + 7 * HR && t < nthSunday(y, 10, 1) + 6 * HR ? -4 * HR : -5 * HR; },
};
const FAM = { asian: { tz: 'utc', rs: 0, re: 420, te: 720 }, london: { tz: 'london', rs: 480, re: 510, te: 720 }, ny: { tz: 'ny', rs: 510, re: 540, te: 720 } };

function make(id, fam, k, ctl, seed) {
  const F = FAM[fam];
  return () => {
    const atr = new Atr(14); let day = null, hi = 0, lo = 0, nR = 0, done = false, idx = -1, seen = 0, rs = seed || 1;
    const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; };
    const need = Math.floor((F.re - F.rs) / 5 * 0.8), nWin = (F.te - F.re) / 5;
    return { id, name: id, tf: 5, onBar(b) {
      const a = atr.push(b); const loc = b.t + TZ[F.tz](b.t), d = Math.floor(loc / DAY), m = (loc % DAY) / 60000;
      if (d !== day) { day = d; hi = -Infinity; lo = Infinity; nR = 0; done = false; seen = 0; idx = ctl ? Math.floor(rnd() * nWin) : -1; }
      if (m >= F.rs && m < F.re) { hi = Math.max(hi, b.h); lo = Math.min(lo, b.l); nR++; return null; }
      if (done || !a || nR < need || m < F.re || m >= F.te) return null;
      const w = hi - lo; const bar = seen++;
      if (w < 1.5 * a || w > 15 * a) { done = true; return null; }
      let side = null, sl, tp;
      if (!ctl) {
        if (b.c > hi) { side = 'buy'; sl = lo - 0.05 * a; tp = b.c + k * (b.c - sl); }
        else if (b.c < lo) { side = 'sell'; sl = hi + 0.05 * a; tp = b.c - k * (sl - b.c); }
      } else if (bar === idx) {
        side = rnd() < 0.5 ? 'buy' : 'sell'; sl = side === 'buy' ? b.c - w : b.c + w; tp = side === 'buy' ? b.c + k * w : b.c - k * w;
      }
      if (!side) return null; done = true;
      return { side, sl, tp, maxBars: 480, maxCostFrac: 0.25 };
    } };
  };
}
const TESTS = [];
for (const fam of Object.keys(FAM)) for (const [ex, k] of [['a', 2], ['b', 1]]) {
  TESTS.push({ id: `${fam}_${ex}`, family: fam, exit: ex, type: 'real', make: make(`${fam}_${ex}`, fam, k, false) });
  for (let s = 1; s <= 3; s++) TESTS.push({ id: `${fam}_${ex}_rnd${s}`, family: fam, exit: ex, type: 'control', make: make(`${fam}_${ex}_rnd${s}`, fam, k, true, 777 + s * 7919 + k * 31 + fam.length * 101) });
}
module.exports = { TESTS, TZ, FAM };

if (require.main === module) (async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics, COSTS } = require('./lib/engine');
  COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((q) => [q, { spread: 0, comm: 0 }]));
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrsess-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  for (const t of TESTS) S.ALLX[t.id] = t.make; const names = TESTS.map((t) => t.id);
  async function run(costs, days, split) {
    const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
    for (const [i, d] of days.entries()) { try { for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); } catch {} if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length }); }
    const out = {};
    for (const t of TESTS) {
      const tr = e.trades.filter((x) => x.strategy === t.id); const side = (q) => tr.filter((x) => x.side === q).reduce((a, x) => a + x.pnl, 0) / 1e4 * 100;
      const A = metrics(tr, 1e4), I = metrics(tr.filter((x) => x.t1 < split), 1e4), O = metrics(tr.filter((x) => x.t1 >= split), 1e4);
      const byYear = {}; for (const y of [...new Set(tr.map((x) => new Date(x.t1).getUTCFullYear()))]) byYear[y] = metrics(tr.filter((x) => new Date(x.t1).getUTCFullYear() === y), 1e4).retPct;
      out[t.id] = { family: t.family, exit: t.exit, type: t.type, n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct,
        selN: I.trades, selRet: I.retPct, selPf: I.pf, selT: I.tStat, holdN: O.trades, holdRet: O.retPct, holdPf: O.pf, longRet: side('buy'), shortRet: side('sell'), byYear,
        pass: t.type === 'real' && I.trades >= 30 && I.pf > 1.1 && I.tStat > 2.5 && O.retPct > 0 && O.pf > 1 };
    }
    return out;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.75; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), split, tests: TESTS.length, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrsess-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
