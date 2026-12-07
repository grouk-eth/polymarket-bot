// Batch 3 on gold, written down BEFORE any result: the SAME entry rules as before, but with a FIXED stop of 50 pips ($5.00) and target 100 pips ($10.00)
// (1 pip = $0.10, 1:2), time stop 8 h. Entry signals taken from: batch 2 (ov, rsi2, squeeze, prev-day breakout/fade, H4 pullback, inside day),
// session-range breakouts (asian/london/ny, exit a), and three candle/chart patterns (soldiers15, piercing60, doubletb60).
// CONTROLS: random side at random bars with the same fixed 50/100 geometry, on 5/15/60-minute bars, 4 seeds each.
// Selection = first 18 months: n>=30, PF>1.1, t>3.0; hold-out = last 6 months ret>0 and PF>1; selection return must beat every control on the same bar size.
// XAUUSD, Dukascopy 1-minute bars (cached 24 months), costs zero / raw. Writes data/rrfix-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
const F = require('./famxau'), X = require('./sessrng'), P = require('./patxau');
const fix = (id, make, tf) => () => { const s = make(); const o = s.onBar; return { ...s, id, name: id, tf: tf || s.tf, onBar(b) { const g = o.call(s, b); if (!g) return g; const buy = g.side === 'buy';
  return { side: g.side, sl: buy ? b.c - 5 : b.c + 5, tp: buy ? b.c + 10 : b.c - 10, maxBars: 480, maxCostFrac: 0.25 }; } }; };
const TESTS = [];
for (const t of F.TESTS.filter((q) => q.type === 'real')) TESTS.push({ id: 'f_' + t.id, type: 'real', make: fix('f_' + t.id, t.make) });
for (const id of ['asian_a', 'london_a', 'ny_a']) TESTS.push({ id: 'f_' + id, type: 'real', make: fix('f_' + id, X.TESTS.find((q) => q.id === id).make) });
for (const id of ['soldiers15', 'piercing60', 'doubletb60']) TESTS.push({ id: 'f_' + id, type: 'real', make: fix('f_' + id, () => P.TESTS.find((q) => q.id === id).make()) });
for (const tf of [5, 15, 60]) for (let s = 1; s <= 4; s++) TESTS.push({ id: `fc${tf}_${s}`, type: 'control', tf, make: fix(`fc${tf}_${s}`, F.mk.rnd(tf, 1, 1, tf === 60 ? 0.02 : tf === 15 ? 0.005 : 0.001, 9000 + tf * 131 + s * 7919), tf) });
module.exports = { TESTS };

if (require.main === module) (async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics, COSTS } = require('./lib/engine');
  COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((q) => [q, { spread: 0, comm: 0 }]));
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrfix-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  for (const t of TESTS) S.ALLX[t.id] = t.make; const names = TESTS.map((t) => t.id);
  const tfOf = Object.fromEntries(TESTS.map((t) => [t.id, t.tf || t.make().tf]));
  async function run(costs, days, split) {
    const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
    for (const [i, d] of days.entries()) { try { for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); } catch {} if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length }); }
    const out = {};
    for (const t of TESTS) {
      const tr = e.trades.filter((x) => x.strategy === t.id); const A = metrics(tr, 1e4), I = metrics(tr.filter((x) => x.t1 < split), 1e4), O = metrics(tr.filter((x) => x.t1 >= split), 1e4);
      out[t.id] = { type: t.type, tf: tfOf[t.id], n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct, selN: I.trades, selRet: I.retPct, selPf: I.pf, selT: I.tStat, holdN: O.trades, holdRet: O.retPct, holdPf: O.pf };
    }
    for (const t of TESTS) if (t.type === 'real') { const r = out[t.id]; const ctl = TESTS.filter((c) => c.type === 'control' && c.tf === tfOf[t.id]).map((c) => out[c.id].selRet);
      r.beatsControls = ctl.length ? r.selRet > Math.max(...ctl) : null; r.pass = r.selN >= 30 && r.selPf > 1.1 && r.selT > 3 && r.holdRet > 0 && r.holdPf > 1 && r.beatsControls === true; }
    return out;
  }
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.75; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), split, tests: TESTS.length, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrfix-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
