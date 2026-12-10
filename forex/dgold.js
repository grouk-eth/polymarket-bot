// Batch 7, written down BEFORE any result, no tuning afterwards. Two things not tested before:
// A) DAILY TREND ON GOLD OVER 6 YEARS: the 4 rules that passed on BTC/ETH (tsmom60, tsmom120, sma50_200, donch55; same vol target 10%, same sizing) on PAXGUSDT daily bars from Binance (gold-backed token,
//    tracks spot gold; earliest data ~2020-08), weekdays only. Cost 0.02% per unit of turnover (gold CFD). Answers the open question "does gold trend-following hold outside the 2024-26 rally?"
//    Also reported: buy & hold Sharpe of the same period (a rule that is just 'long' is not evidence), % of time long, and return per calendar year.
// B) ETH/BTC RATIO REVERSION (market neutral, not a directional bounce): z-score of log(ETH/BTC) against its own 30-day mean/sd. Long the ratio (long ETH, short BTC) when z <= -2, short the ratio when z >= +2,
//    exit when |z| <= 0.5 or after 15 days. Vol-scaled to 10%. Cost 0.20% per unit of turnover (two legs at 0.10%). Binance daily bars from 2017-09.
// 5 tests in total, so PASS = t > 2.6, Sharpe > 0.4, both halves of the sample positive, Sharpe above the 95th percentile of 300 random-sign controls with the same average hold.
// Writes data/rrdgold.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs'); const path = require('path');
const { RULES, scaled, stat, ctlSharpes, loadCrypto } = require('./dtrend');
async function paxgDaily() { const out = []; for (let from = Date.UTC(2019, 0, 1); ; ) { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT&interval=1d&startTime=${from}&limit=1000`); const k = await r.json(); if (!Array.isArray(k) || !k.length) break; for (const x of k) out.push({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] }); from = k[k.length - 1][0] + 864e5; if (k.length < 1000) break; }
  const today = new Date(); today.setUTCHours(0, 0, 0, 0); return out.filter((b) => b.t < today.getTime() && ![0, 6].includes(new Date(b.t).getUTCDay())); }
const yearly = (net, bars) => { const y = {}; for (const q of net) { const yr = new Date(bars[q.i].t).getUTCFullYear(); y[yr] = (y[yr] || 1) * (1 + q.ret); } return Object.fromEntries(Object.entries(y).map(([k, v]) => [k, +((v - 1) * 100).toFixed(1)])); };
(async () => {
  const DATA = path.join(__dirname, 'data'); const res = { generatedAt: Date.now(), tests: {} };
  const P = await paxgDaily(); const C = P.map((b) => b.c), H = P.map((b) => b.h), L = P.map((b) => b.l); const half = Math.floor(C.length / 2);
  const bh = stat(C.map((c, i) => (i ? c / C[i - 1] - 1 : 0)).slice(1), 260); res.gold = { days: C.length, from: P[0].t, to: P[P.length - 1].t, buyHoldSharpe: bh.sharpe, buyHoldAnnPct: bh.ann };
  for (const name of Object.keys(RULES)) { const pos = RULES[name](C, H, L); const x = scaled('XAUUSD', pos, C); const all = stat(x.net.map((q) => q.ret), 260), h1 = stat(x.net.filter((q) => q.i < half).map((q) => q.ret), 260), h2 = stat(x.net.filter((q) => q.i >= half).map((q) => q.ret), 260);
    const flips = pos.reduce((a, p, i) => a + (i && p !== pos[i - 1] ? 1 : 0), 0) || 1; const avgHold = Math.max(2, C.length / flips); const ctl = ctlSharpes('XAUUSD', C, avgHold, 300); const p95 = ctl[Math.floor(ctl.length * 0.95)];
    res.tests['gold_' + name] = { sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, ctlP95: p95, avgHold, timeLongPct: pos.filter((p) => p > 0).length / pos.length * 100, timeShortPct: pos.filter((p) => p < 0).length / pos.length * 100, byYear: yearly(x.net, P),
      pass: all.t > 2.6 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > p95 }; }
  const B = await loadCrypto('BTCUSD'), E = await loadCrypto('ETHUSD'); const eb = new Map(E.map((b) => [b.t, b.c])); const J = B.filter((b) => eb.has(b.t)).map((b) => ({ t: b.t, c: eb.get(b.t) / b.c }));
  const R = J.map((b) => b.c); const lr = R.map(Math.log); const pos = []; let p = 0, held = 0;
  for (let i = 0; i < R.length; i++) { if (i < 30) { pos.push(0); continue; } let m = 0; for (let k = i - 29; k <= i; k++) m += lr[k]; m /= 30; let v = 0; for (let k = i - 29; k <= i; k++) v += (lr[k] - m) ** 2; const sd = Math.sqrt(v / 30) || 1e-9; const z = (lr[i] - m) / sd;
    if (p !== 0) held++; if (p !== 0 && (Math.abs(z) <= 0.5 || held >= 15)) { p = 0; held = 0; } if (p === 0) { if (z <= -2) { p = 1; held = 0; } else if (z >= 2) { p = -1; held = 0; } } pos.push(p); }
  const x = scaled('BTCUSD', pos, R); const adj = x.net.map((q) => ({ ...q, ret: q.ret - 0.001 * q.turn })); // BTCUSD cost 0.10% already in; extra 0.10% = 0.20% for two legs
  const hh = Math.floor(R.length / 2); const all = stat(adj.map((q) => q.ret), 365), h1 = stat(adj.filter((q) => q.i < hh).map((q) => q.ret), 365), h2 = stat(adj.filter((q) => q.i >= hh).map((q) => q.ret), 365);
  const flips = pos.reduce((a, q, i) => a + (i && q !== pos[i - 1] ? 1 : 0), 0) || 1; const avgHold = Math.max(2, R.length / flips); const ctl = ctlSharpes('BTCUSD', R, avgHold, 300); const p95 = ctl[Math.floor(ctl.length * 0.95)];
  res.tests.ethbtc_revert = { days: R.length, sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, ctlP95: p95, avgHold, timeInPct: pos.filter((q) => q !== 0).length / pos.length * 100, byYear: yearly(adj, J), pass: all.t > 2.6 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > p95 };
  fs.writeFileSync(path.join(DATA, 'rrdgold.json'), JSON.stringify(res)); console.log('FINISHED');
})().catch((e) => { console.error(e); process.exit(1); });
