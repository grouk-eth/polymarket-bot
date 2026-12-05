// Research: the gold trend breakout (EMA50>EMA200 filter + 20-bar Donchian breakout, SL 2 ATR, TP 4 ATR) on 5, 15, 30 and 60-minute bars.
// 'bars' = same bar counts as the H1 version; 'time' = lookbacks scaled so they span the same hours as on H1.
// XAUUSD only, Dukascopy, 24 months, costs zero / raw. Writes data/rrtf-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
const S = require('./lib/strategies');
const { day } = require('./lib/data');
const { Engine, metrics, COSTS } = require('./lib/engine');

COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((k) => [k, { spread: 0, comm: 0 }]));
const DATA = path.join(__dirname, 'data');
const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrtf-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
const ema = (prev, x, n) => (prev == null ? x : prev + (2 / (n + 1)) * (x - prev));

function make(tf, k, id) { // k = lookback scale (1 = same bar counts as H1)
  return () => {
    let e50 = null, e200 = null, n = 0, atr = null, atrN = 0, prevC = null; const hist = []; const A = Math.round(14 * k), D = Math.round(20 * k);
    return { id, name: `Trend ${tf}m x${k}`, tf, onBar(b) {
      n++; e50 = ema(e50, b.c, 50 * k); e200 = ema(e200, b.c, 200 * k);
      const tr = prevC == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - prevC), Math.abs(b.l - prevC)); prevC = b.c; atrN++;
      atr = atr == null ? tr : atr + (tr - atr) / A; const a = atrN >= A ? atr : null;
      const prev = hist.slice(-D); hist.push(b); if (hist.length > D + 10) hist.shift();
      if (n < 220 * k || !a || prev.length < D) return null;
      const hi = Math.max(...prev.map((x) => x.h)), lo = Math.min(...prev.map((x) => x.l));
      if (e50 > e200 && b.c > hi) return { side: 'buy', sl: b.c - 2 * a, tp: b.c + 4 * a };
      if (e50 < e200 && b.c < lo) return { side: 'sell', sl: b.c + 2 * a, tp: b.c - 4 * a };
      return null;
    } };
  };
}
const V = [];
for (const tf of [5, 15, 30, 60]) { V.push([`tf${tf}-bars`, tf, 1]); if (tf !== 60) V.push([`tf${tf}-time`, tf, 60 / tf]); }
for (const [id, tf, k] of V) S.ALLX[id] = make(tf, k, id);
const names = [...V.map((v) => v[0]), 'trend']; // plain 'trend' = the paper strategy, as a control (must equal tf60-bars)

async function run(costs, days, split) {
  const e = new Engine({ balance: 10000, costs, symbols: ['XAUUSD'], strategies: names });
  for (const [i, d] of days.entries()) {
    const m = []; try { for (const b of await day('XAUUSD', d)) m.push(b); } catch {}
    for (const b of m) e.bar('XAUUSD', b);
    if (i % 20 === 0) progress({ phase: costs, done: i + 1, total: days.length });
  }
  const out = {};
  for (const id of names) {
    const tr = e.trades.filter((t) => t.strategy === id); const side = (x) => tr.filter((t) => t.side === x).reduce((a, t) => a + t.pnl, 0) / 1e4 * 100;
    const A = metrics(tr, 1e4), I = metrics(tr.filter((t) => t.t1 < split), 1e4), O = metrics(tr.filter((t) => t.t1 >= split), 1e4);
    const byYear = {}; for (const y of [...new Set(tr.map((t) => new Date(t.t1).getUTCFullYear()))]) byYear[y] = metrics(tr.filter((t) => new Date(t.t1).getUTCFullYear() === y), 1e4).retPct;
    out[id] = { n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct, isRet: I.retPct, osRet: O.retPct, nIS: I.trades, nOS: O.trades, longRet: side('buy'), shortRet: side('sell'), byYear,
      pass: A.trades >= 30 && A.pf > 1.1 && A.tStat > 2 && I.retPct > 0 && O.retPct > 0 };
  }
  return out;
}
(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.6; const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), variants: V, runs: {} };
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, days, split);
  fs.writeFileSync(path.join(DATA, 'rrtf-xau.json'), JSON.stringify(res)); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
