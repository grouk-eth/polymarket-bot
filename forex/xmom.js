// Batch 8, written down BEFORE any result, no tuning afterwards: CROSS-COIN MOMENTUM on crypto (rank coins against each other, instead of timing one coin).
// Universe: BTC, ETH, BNB, XRP, ADA, DOGE, LTC, LINK, TRX, SOL (Binance daily bars from listing, 2017-09 onward; a coin joins once it has the lookback of history). Needs >= 6 eligible coins on a rebalance day.
// Rule: every 7 days, on the close, rank the eligible coins by their return over LB days (LB = 14, 28 or 56). 
//   LS : long the top 3, short the bottom 3 (equal weights, dollar neutral).     LO : long the top 3 only.
// Held for the 7 days (weights fixed), cost 0.15% per unit of turnover. Portfolio scaled to 10% annual vol with the trailing 60-day vol (cap 2x), scale applied to returns and costs alike. Funding/borrow for the short side is NOT included (flatters LS).
// CONTROL: same structure but the 3 (or 3+3) coins are picked at RANDOM among the eligible ones, 300 draws. A rule must beat the 95th percentile of its own controls.
// 6 tests, so PASS = t > 2.8, Sharpe > 0.4, both halves of the sample positive, Sharpe above control p95. Also reported: correlation of the daily returns with BTC and the Sharpe of plain BTC over the same days.
// KNOWN BIAS (cannot be removed): only coins that still trade today are in the universe (dead and delisted coins are missing). Read a pass with a haircut.
// Writes data/rrxmom.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs'); const path = require('path'); const { stat } = require('./dtrend'); const DAY = 864e5;
const COINS = ['BTC', 'ETH', 'BNB', 'XRP', 'ADA', 'DOGE', 'LTC', 'LINK', 'TRX', 'SOL'];
async function load(c) { const out = []; let t = Date.UTC(2017, 8, 1); while (t < Date.now()) { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${c}USDT&interval=1d&startTime=${t}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(c + ' binance ' + r.status); const k = await r.json(); if (!k.length) break; for (const x of k) out.push({ t: x[0], c: +x[4] }); t = k[k.length - 1][0] + DAY; await new Promise((q) => setTimeout(q, 150)); }
  const today = Math.floor(Date.now() / DAY) * DAY; return out.filter((b) => b.t < today); }
const COST = 0.0015;
function run(M, T, LB, mode, rnd) { // M: coin -> Map(t->close); returns daily {t, ret} net of cost, scaled
  const raw = []; let w = {}; const coins = Object.keys(M);
  for (let i = 1; i < T.length; i++) { const t = T[i], tp = T[i - 1]; let turn = 0;
    if (i % 7 === 0 && i > LB) { const el = coins.filter((c) => M[c].has(T[i - 1]) && M[c].has(T[i - 1 - LB]) && M[c].has(t)); const nw = {};
      if (el.length >= 6) { let order; if (rnd) { order = el.slice(); for (let k = order.length - 1; k > 0; k--) { const j = Math.floor(rnd() * (k + 1)); [order[k], order[j]] = [order[j], order[k]]; } } else order = el.slice().sort((a, b) => M[b].get(T[i - 1]) / M[b].get(T[i - 1 - LB]) - M[a].get(T[i - 1]) / M[a].get(T[i - 1 - LB]));
        for (const c of order.slice(0, 3)) nw[c] = 1 / 3; if (mode === 'LS') for (const c of order.slice(-3)) nw[c] = -1 / 3; }
      for (const c of new Set([...Object.keys(w), ...Object.keys(nw)])) turn += Math.abs((nw[c] || 0) - (w[c] || 0)); w = nw; }
    let g = 0; for (const [c, wt] of Object.entries(w)) if (M[c].has(t) && M[c].has(tp)) g += wt * (M[c].get(t) / M[c].get(tp) - 1);
    raw.push({ t, g, cost: COST * turn, active: Object.keys(w).length > 0 }); }
  const out = []; for (let i = 0; i < raw.length; i++) { let s = 0; if (i >= 61) { let a = 0, b = 0, n = 0; for (let k = i - 60; k < i; k++) { if (!raw[k].active) continue; a += raw[k].g; b += raw[k].g * raw[k].g; n++; } if (n > 30) { const sd = Math.sqrt(Math.max(b / n - (a / n) ** 2, 0)) * Math.sqrt(365); s = sd > 0 ? Math.min(2, 0.10 / sd) : 0; } }
    if (raw[i].active) out.push({ t: raw[i].t, ret: s * (raw[i].g - raw[i].cost) }); }
  return out; }
const corr = (a, b) => { const n = a.length; const ma = a.reduce((x, y) => x + y, 0) / n, mb = b.reduce((x, y) => x + y, 0) / n; let s = 0, sa = 0, sb = 0; for (let i = 0; i < n; i++) { s += (a[i] - ma) * (b[i] - mb); sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2; } return s / Math.sqrt(sa * sb || 1e-12); };
(async () => {
  const M = {}; for (const c of COINS) { const bars = await load(c); M[c] = new Map(bars.map((b) => [b.t, b.c])); }
  const T = [...new Set(Object.values(M).flatMap((m) => [...m.keys()]))].sort((a, b) => a - b); const res = { generatedAt: Date.now(), days: T.length, from: T[0], tests: {} };
  for (const LB of [14, 28, 56]) for (const mode of ['LS', 'LO']) { const id = `${mode}_${LB}`; const r = run(M, T, LB, mode, null); const rets = r.map((q) => q.ret); const half = Math.floor(r.length / 2); const all = stat(rets, 365), h1 = stat(rets.slice(0, half), 365), h2 = stat(rets.slice(half), 365);
    const ctl = []; for (let s = 1; s <= 300; s++) { let rs = s * 7919 + LB * 31 + (mode === 'LS' ? 1 : 2); const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; }; ctl.push(stat(run(M, T, LB, mode, rnd).map((q) => q.ret), 365).sharpe); } ctl.sort((a, b) => a - b);
    const btc = r.map((q) => { const i = T.indexOf(q.t); return M.BTC.has(T[i]) && M.BTC.has(T[i - 1]) ? M.BTC.get(T[i]) / M.BTC.get(T[i - 1]) - 1 : 0; });
    const yrs = {}; r.forEach((q) => { const y = new Date(q.t).getUTCFullYear(); yrs[y] = (yrs[y] || 1) * (1 + q.ret); });
    res.tests[id] = { days: r.length, sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, ctlMedian: ctl[150], ctlP95: ctl[285], corrBTC: corr(rets, btc), btcSharpe: stat(btc, 365).sharpe, byYear: Object.fromEntries(Object.entries(yrs).map(([y, v]) => [y, +((v - 1) * 100).toFixed(1)])),
      pass: all.t > 2.8 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > ctl[285] }; }
  fs.writeFileSync(path.join(__dirname, 'data', 'rrxmom.json'), JSON.stringify(res)); console.log('FINISHED');
})().catch((e) => { console.error(e); process.exit(1); });
