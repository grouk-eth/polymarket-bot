// Batch 6, written down BEFORE any result, no tuning afterwards: SHORT-HORIZON rules for BTC/ETH daily bars (Binance, 2017-09 onward), to see whether a second sleeve
// (one that takes bounces / counter-moves, which the 60-day trend rule by design does not) has any edge on its own and whether it improves the trend sleeve.
//   mom10, mom20 : sign(close / close[-N] - 1)  (short-term trend, long/short)
//   rsi2         : long when RSI(2) < 10, exit when RSI(2) > 60; short when RSI(2) > 90, exit when RSI(2) < 40; 7-day time stop (mean reversion)
//   bb20         : long when close < SMA20 - 2 sd, exit when close > SMA20; short when close > SMA20 + 2 sd, exit when close < SMA20 (mean reversion)
// Same engine as dtrend.js: signal on close t, position over t+1, 10% annual vol target (cap 2x), cost 0.10% per unit of turnover, 300 random-sign controls with same average hold.
// 4 rules x 2 markets = 8 tests, so PASS = t > 2.8, Sharpe > 0.4, both halves of the sample positive, Sharpe above the 95th control percentile.
// BLEND: 50/50 with tsmom60 (the running trend sleeve); reported as Sharpe and max drawdown vs tsmom60 alone, plus correlation. Writes data/rrdshort.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
const { RULES, scaled, stat, ctlSharpes, loadCrypto } = require('./dtrend');
const sma = (C, i, n) => { let s = 0; for (let k = i - n + 1; k <= i; k++) s += C[k]; return s / n; };
const SR = {
  mom10: (C) => C.map((c, i) => (i >= 10 ? Math.sign(c / C[i - 10] - 1) : 0)),
  mom20: (C) => C.map((c, i) => (i >= 20 ? Math.sign(c / C[i - 20] - 1) : 0)),
  rsi2: (C) => { const out = []; let pos = 0, held = 0; for (let i = 0; i < C.length; i++) { if (i < 3) { out.push(0); continue; } let g = 0, l = 0; for (let k = i - 1; k <= i; k++) { const d = C[k] - C[k - 1]; if (d > 0) g += d; else l -= d; } const rsi = l === 0 ? 100 : 100 - 100 / (1 + g / l);
    if (pos !== 0) held++; if (pos === 1 && (rsi > 60 || held >= 7)) pos = 0; else if (pos === -1 && (rsi < 40 || held >= 7)) pos = 0; if (pos === 0) { held = 0; if (rsi < 10) pos = 1; else if (rsi > 90) pos = -1; } out.push(pos); } return out; },
  bb20: (C) => { const out = []; let pos = 0; for (let i = 0; i < C.length; i++) { if (i < 20) { out.push(0); continue; } const m = sma(C, i, 20); let v = 0; for (let k = i - 19; k <= i; k++) v += (C[k] - m) ** 2; const sd = Math.sqrt(v / 20);
    if (pos === 1 && C[i] > m) pos = 0; else if (pos === -1 && C[i] < m) pos = 0; if (pos === 0) { if (C[i] < m - 2 * sd) pos = 1; else if (C[i] > m + 2 * sd) pos = -1; } out.push(pos); } return out; },
};
const corr = (a, b) => { const n = a.length; const ma = a.reduce((x, y) => x + y, 0) / n, mb = b.reduce((x, y) => x + y, 0) / n; let s = 0, sa = 0, sb = 0; for (let i = 0; i < n; i++) { s += (a[i] - ma) * (b[i] - mb); sa += (a[i] - ma) ** 2; sb += (b[i] - mb) ** 2; } return s / Math.sqrt(sa * sb || 1e-12); };
(async () => {
  const DATA = path.join(__dirname, 'data'); fs.mkdirSync(DATA, { recursive: true }); const res = { generatedAt: Date.now(), markets: {} };
  for (const sym of ['BTCUSD', 'ETHUSD']) {
    const bars = await loadCrypto(sym); const C = bars.map((b) => b.c); const half = Math.floor(C.length / 2);
    const base = scaled(sym, RULES.tsmom60(C), C); const baseByI = new Map(base.net.map((q) => [q.i, q.ret])); const baseAll = stat(base.net.map((q) => q.ret), 365);
    const M = { from: bars[0].t, to: bars[bars.length - 1].t, days: bars.length, trend60: { sharpe: baseAll.sharpe, ddPct: baseAll.dd, annPct: baseAll.ann }, rules: {} };
    for (const [name, f] of Object.entries(SR)) {
      const pos = f(C); const x = scaled(sym, pos, C); const all = stat(x.net.map((q) => q.ret), 365), h1 = stat(x.net.filter((q) => q.i < half).map((q) => q.ret), 365), h2 = stat(x.net.filter((q) => q.i >= half).map((q) => q.ret), 365);
      const flips = pos.reduce((a, p, i) => a + (i && p !== pos[i - 1] ? 1 : 0), 0) || 1; const avgHold = Math.max(2, C.length / flips); const ctl = ctlSharpes(sym, C, avgHold, 300); const p95 = ctl[Math.floor(ctl.length * 0.95)], med = ctl[Math.floor(ctl.length / 2)];
      const own = x.net.map((q) => q.ret), tr = x.net.map((q) => baseByI.get(q.i) ?? 0); const blend = stat(own.map((r, k) => 0.5 * r + 0.5 * tr[k]), 365);
      const inPos = pos.filter((p) => p !== 0).length / pos.length;
      M.rules[name] = { sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, avgHold, timeInMarket: inPos, ctlMedian: med, ctlP95: p95, corrToTrend: corr(own, tr), blendSharpe: blend.sharpe, blendDD: blend.dd,
        pass: all.t > 2.8 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > p95 };
    }
    res.markets[sym] = M;
  }
  fs.writeFileSync(path.join(DATA, 'rrdshort.json'), JSON.stringify(res)); console.log(JSON.stringify(res, (k, v) => (typeof v === 'number' ? +v.toFixed(2) : v), 1));
})().catch((e) => { console.error(e); process.exit(1); });
