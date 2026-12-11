// Batch 11, written down BEFORE any result, no tuning afterwards: do the SHORTS in the BTC/ETH daily trend rules earn their place? (the desk is short right now and the owner asked for upside trades.)
// Rules unchanged from dtrend.js: tsmom60 and donch55, BTC and ETH, Binance daily bars from 2017-09, same 10% vol target, 0.10% cost per unit of turnover.
// For each rule and market three variants are measured: BOTH (long and short, as on paper), LF (long-or-flat: shorts replaced by cash) and SHORTLEG (short positions only, flat otherwise).
// CONTROL for LF and SHORTLEG: random on/off blocks with the same on-fraction and the same average block length (long only for LF, short only for SHORTLEG), 300 draws, same sizing and costs.
// 4 LF tests (2 rules x 2 markets): PASS = t > 2.6, Sharpe > 0.4, both halves positive, Sharpe above control p95. DECISION rule for the shorts (fixed now): the short leg is 'supported' in a market only if its own Sharpe is > 0 in BOTH halves and above its control p95; otherwise it is 'not supported'.
// Also reported: BOTH vs LF Sharpe and max drawdown, and buy-and-hold Sharpe. Writes data/rrdlf.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs'); const path = require('path'); const { RULES, scaled, stat, loadCrypto } = require('./dtrend');
const runs = (pos, v) => { const on = [], off = []; let cur = null, n = 0; for (const p of pos) { const s = p === v ? 1 : 0; if (cur === null || s !== cur) { if (cur !== null) (cur ? on : off).push(n); cur = s; n = 0; } n++; } if (cur !== null) (cur ? on : off).push(n); const m = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 1); return { lon: Math.max(1.5, m(on)), loff: Math.max(1.5, m(off)) }; };
function ctl(sym, C, v, lon, loff, n) { const out = []; for (let s = 1; s <= n; s++) { let rs = s * 7919 + 29 + (v > 0 ? 0 : 1000); const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; }; let on = rnd() < lon / (lon + loff); const pos = C.map(() => { if (rnd() < 1 / (on ? lon : loff)) on = !on; return on ? v : 0; }); out.push(stat(scaled(sym, pos, C).net.map((q) => q.ret), 365).sharpe); } return out.sort((a, b) => a - b); }
(async () => {
  const res = { generatedAt: Date.now(), tests: {} };
  for (const sym of ['BTCUSD', 'ETHUSD']) { const bars = await loadCrypto(sym); const C = bars.map((b) => b.c), H = bars.map((b) => b.h), L = bars.map((b) => b.l); const half = Math.floor(C.length / 2);
    const bh = stat(C.map((c, i) => (i ? c / C[i - 1] - 1 : 0)).slice(1), 365);
    for (const name of ['tsmom60', 'donch55']) { const pos = RULES[name](C, H, L); const variants = { BOTH: pos, LF: pos.map((p) => Math.max(p, 0)), SHORTLEG: pos.map((p) => Math.min(p, 0)) }; const o = { buyHoldSharpe: bh.sharpe };
      for (const [vn, vp] of Object.entries(variants)) { const x = scaled(sym, vp, C); const r = x.net.map((q) => q.ret); const all = stat(r, 365), h1 = stat(x.net.filter((q) => q.i < half).map((q) => q.ret), 365), h2 = stat(x.net.filter((q) => q.i >= half).map((q) => q.ret), 365);
        o[vn] = { sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, onPct: vp.filter((p) => p !== 0).length / vp.length * 100 };
        if (vn !== 'BOTH') { const v = vn === 'LF' ? 1 : -1; const { lon, loff } = runs(vp, v); const cs = ctl(sym, C, v, lon, loff, 300); o[vn].ctlMedian = cs[150]; o[vn].ctlP95 = cs[285];
          o[vn].pass = vn === 'LF' ? all.t > 2.6 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > cs[285] : undefined; if (vn === 'SHORTLEG') o[vn].supported = all.sharpe > 0 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > cs[285]; } }
      res.tests[`${sym}_${name}`] = o; } }
  fs.writeFileSync(path.join(__dirname, 'data', 'rrdlf.json'), JSON.stringify(res)); console.log('FINISHED');
})().catch((e) => { console.error(e); process.exit(1); });
