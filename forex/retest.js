// Batch 4 on gold, written down BEFORE any result: BREAKOUT + RETEST entries (wait for price to come back to the broken level and hold it).
//   levels: previous UTC day high/low ("pd") or the Asian range 00-07 UTC high/low ("as"); H1 bars, trade window 07-17 UTC, one trade per day.
//   Setup: an H1 close beyond the level arms it. Within the next 8 H1 bars, a bar that dips back to within 0.2 ATR of the level (wick) and CLOSES back on the breakout side
//   triggers the entry (buy above a high / sell below a low). If an H1 close goes back 0.5 ATR through the level instead, the setup is dead for the day.
//   exits: 'a' = stop 0.5 ATR beyond the level, target 2R (R = entry-stop, must be 0.3-3 ATR);  'f' = fixed stop 50 pips ($5) / target 100 pips ($10), 1:2 (as the user asked).
// 4 real tests (pd_a, pd_f, as_a, as_f). CONTROLS: random side/random bar, same exits (g2 = 1.5/3 ATR for 'a', fixed 5/10 for 'f'), 4 seeds each.
// Selection = first 18 months: n>=30, PF>1.1, t>3.0; hold-out = last 6 months ret>0 and PF>1; selection return must beat every control with the same exit.
// XAUUSD, Dukascopy 1-minute bars (cached 24 months), costs zero / raw. Writes data/rrrt-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
const F = require('./famxau');
class Atr { constructor(n) { this.n = n; this.v = null; this.pc = null; this.k = 0; }
  push(b) { const tr = this.pc == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - this.pc), Math.abs(b.l - this.pc)); this.pc = b.c; this.k++; this.v = this.v == null ? tr : this.v + (tr - this.v) / this.n; return this.k >= this.n ? this.v : null; } }
const DAY = 864e5;
function make(level, exit) {
  return () => { const atr = new Atr(14); let d = null, hi = -Infinity, lo = Infinity, pH = null, pL = null, aH = null, aL = null, aN = 0, aHi = -Infinity, aLo = Infinity, st = null, done = false;
    return { tf: 60, onBar(b) { const a = atr.push(b); const dd = Math.floor(b.t / DAY), h = new Date(b.t).getUTCHours();
      if (dd !== d) { if (d !== null) { pH = hi; pL = lo; } d = dd; hi = -Infinity; lo = Infinity; aHi = -Infinity; aLo = Infinity; aN = 0; aH = aL = null; st = null; done = false; }
      hi = Math.max(hi, b.h); lo = Math.min(lo, b.l);
      if (h < 7) { aHi = Math.max(aHi, b.h); aLo = Math.min(aLo, b.l); aN++; if (h === 6 && aN >= 6) { aH = aHi; aL = aLo; } return null; }
      if (!a || done || h >= 17) return null; const up = level === 'pd' ? pH : aH, dn = level === 'pd' ? pL : aL; if (up == null || dn == null) return null;
      if (!st) { if (b.c > up) st = { side: 'buy', lvl: up, n: 0 }; else if (b.c < dn) st = { side: 'sell', lvl: dn, n: 0 }; return null; }
      st.n++; const buy = st.side === 'buy', L = st.lvl;
      if (st.n > 8 || (buy ? b.c < L - 0.5 * a : b.c > L + 0.5 * a)) { done = true; return null; }
      const touch = buy ? b.l <= L + 0.2 * a : b.h >= L - 0.2 * a, hold = buy ? b.c > L : b.c < L; if (!(touch && hold)) return null; done = true;
      if (exit === 'f') return { side: st.side, sl: buy ? b.c - 5 : b.c + 5, tp: buy ? b.c + 10 : b.c - 10, maxBars: 480, maxCostFrac: 0.25 };
      const sl = buy ? L - 0.5 * a : L + 0.5 * a, R = Math.abs(b.c - sl); if (R < 0.3 * a || R > 3 * a) return null;
      return { side: st.side, sl, tp: buy ? b.c + 2 * R : b.c - 2 * R, maxBars: 1440, maxCostFrac: 0.25 }; } }; };
}
const wrapFix = (mkr) => () => { const s = mkr(); const o = s.onBar; return { ...s, onBar(b) { const g = o.call(s, b); if (!g) return g; const buy = g.side === 'buy'; return { side: g.side, sl: buy ? b.c - 5 : b.c + 5, tp: buy ? b.c + 10 : b.c - 10, maxBars: 480, maxCostFrac: 0.25 }; } }; };
const TESTS = [];
for (const lv of ['pd', 'as']) for (const ex of ['a', 'f']) TESTS.push({ id: `${lv}_${ex}`, type: 'real', ex, make: make(lv, ex) });
for (let s = 1; s <= 4; s++) { TESTS.push({ id: `ra_${s}`, type: 'control', ex: 'a', make: F.mk.rnd(60, 1.5, 3, 0.02, 5000 + s * 6007) }); TESTS.push({ id: `rf_${s}`, type: 'control', ex: 'f', make: wrapFix(F.mk.rnd(60, 1, 1, 0.02, 6000 + s * 5003)) }); }
module.exports = { TESTS };

if (require.main === module) (async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics, COSTS } = require('./lib/engine');
  COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((q) => [q, { spread: 0, comm: 0 }]));
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrrt-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  for (const t of TESTS) S.ALLX[t.id] = t.make; const names = TESTS.map((t) => t.id);
  async function run(costs, days, split) {
    const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
    for (const [i, d] of days.entries()) { try { for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); } catch {} if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length }); }
    const out = {};
    for (const t of TESTS) { const tr = e.trades.filter((x) => x.strategy === t.id); const A = metrics(tr, 1e4), I = metrics(tr.filter((x) => x.t1 < split), 1e4), O = metrics(tr.filter((x) => x.t1 >= split), 1e4);
      const sd = (q) => tr.filter((x) => x.side === q).reduce((a, x) => a + x.pnl, 0) / 100;
      out[t.id] = { type: t.type, ex: t.ex, n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, dd: A.maxDDPct, selN: I.trades, selRet: I.retPct, selPf: I.pf, selT: I.tStat, holdN: O.trades, holdRet: O.retPct, holdPf: O.pf, longRet: sd('buy'), shortRet: sd('sell') }; }
    for (const t of TESTS) if (t.type === 'real') { const r = out[t.id]; const ctl = TESTS.filter((c) => c.type === 'control' && c.ex === t.ex).map((c) => out[c.id].selRet);
      r.beatsControls = r.selRet > Math.max(...ctl); r.pass = r.selN >= 30 && r.selPf > 1.1 && r.selT > 3 && r.holdRet > 0 && r.holdPf > 1 && r.beatsControls; }
    return out;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.75; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), split, tests: TESTS.length, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrrt-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
