// Batch 9, written down BEFORE any result, no tuning afterwards: FASTER trend on BTC and ETH (4-hour bars), because the daily rules trade only a few times a year.
// Rule tsmom4h_N: position = sign(close / close[-N bars] - 1), N = 6 (1 day), 18 (3 days), 42 (7 days) of 4-hour bars; signal on the bar close, held over the next bar (no look-ahead), long/short.
// Binance 4h bars from 2017-09. Position scaled to 10% annual vol with the trailing 360-bar (60-day) vol (cap 2x). Cost 0.10% per unit of turnover (taker fee + slippage; funding not included).
// CONTROL: random-sign position with the same average holding time, 300 draws, same sizing and costs. 3 rules x 2 markets = 6 tests, so PASS = t > 2.8, Sharpe > 0.4, both halves of the sample positive, Sharpe above control p95.
// Also reported: trades per year, yearly cost drag, and the same rule's result with ZERO cost (shows whether any edge exists before costs). Writes data/rrh4mom.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs'); const path = require('path'); const H4 = 4 * 36e5, PPY = 2190, COST = 0.001;
async function load(sy) { const out = []; let t = Date.UTC(2017, 8, 1); const now = Date.now(); while (t < now) { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sy}&interval=4h&startTime=${t}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(sy + ' ' + r.status); const k = await r.json(); if (!k.length) break; for (const x of k) out.push({ t: x[0], c: +x[4] }); t = k[k.length - 1][0] + H4; await new Promise((q) => setTimeout(q, 150)); } const cut = Math.floor(now / H4) * H4; return out.filter((b) => b.t + H4 <= cut); }
function scaled(C, pos, cost) { const r = C.map((c, i) => (i ? c / C[i - 1] - 1 : 0)); const w = []; for (let i = 0; i < C.length; i++) { let vol = 0; if (i > 361) { let s = 0, s2 = 0; for (let k = i - 359; k <= i; k++) { s += r[k]; s2 += r[k] * r[k]; } vol = Math.sqrt(Math.max(s2 / 360 - (s / 360) ** 2, 0)) * Math.sqrt(PPY); } w.push(vol > 0 ? Math.min(2, 0.10 / vol) * pos[i] : 0); }
  const net = []; let turn = 0; for (let i = 1; i < C.length; i++) { const tn = Math.abs(w[i - 1] - (i >= 2 ? w[i - 2] : 0)); turn += tn; net.push({ i, ret: w[i - 1] * r[i] - cost * tn }); } return { net, turn }; }
const stat = (r) => { const n = r.length; const m = r.reduce((a, x) => a + x, 0) / n; const sd = Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1)) || 1e-12; return { sharpe: m / sd * Math.sqrt(PPY), t: m / (sd / Math.sqrt(n)), ann: m * PPY * 100 }; };
const ctl = (C, avgHold, n) => { const out = []; for (let s = 1; s <= n; s++) { let rs = s * 7919 + 17; const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; }; let p = 1; const pos = C.map(() => { if (rnd() < 1 / avgHold) p = -p; return p; }); out.push(stat(scaled(C, pos, COST).net.map((q) => q.ret)).sharpe); } return out.sort((a, b) => a - b); };
(async () => {
  const res = { generatedAt: Date.now(), tests: {} };
  for (const [sym, sy] of [['BTC', 'BTCUSDT'], ['ETH', 'ETHUSDT']]) { const bars = await load(sy); const C = bars.map((b) => b.c); const half = Math.floor(C.length / 2); const yrs = C.length / PPY;
    for (const N of [6, 18, 42]) { const pos = C.map((c, i) => (i >= N ? Math.sign(c / C[i - N] - 1) : 0)); const x = scaled(C, pos, COST), z = scaled(C, pos, 0);
      const all = stat(x.net.map((q) => q.ret)), h1 = stat(x.net.filter((q) => q.i < half).map((q) => q.ret)), h2 = stat(x.net.filter((q) => q.i >= half).map((q) => q.ret)), zero = stat(z.net.map((q) => q.ret));
      const flips = pos.reduce((a, p, i) => a + (i && p !== pos[i - 1] ? 1 : 0), 0) || 1; const avgHold = Math.max(2, C.length / flips); const cs = ctl(C, avgHold, 300);
      res.tests[`${sym}_${N}`] = { bars: C.length, sharpe: all.sharpe, t: all.t, annPct: all.ann, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, zeroCostSharpe: zero.sharpe, flipsPerYear: flips / yrs, costDragPctPerYear: x.turn / yrs * COST * 100, ctlMedian: cs[150], ctlP95: cs[285],
        pass: all.t > 2.8 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > cs[285] }; } }
  fs.writeFileSync(path.join(__dirname, 'data', 'rrh4mom.json'), JSON.stringify(res)); console.log('FINISHED');
})().catch((e) => { console.error(e); process.exit(1); });
