// Batch 6, written down BEFORE any result: the SAME two rules that passed on BTC/ETH (tsmom60, donch55; same sizing, same pass test) on 8 more liquid coins,
// to see whether the rule holds beyond BTC/ETH and to get more trades per year. Binance daily bars from listing (SOL from 2020-08), costs 0.15% per unit of position change.
// Pass per coin: t > 2.5, Sharpe > 0.4, both halves positive, Sharpe above the 95th percentile of 300 random-sign controls with the same average holding time. Needs >= 3 years of data.
// KNOWN BIAS (cannot be removed): these are coins that still trade on Binance today; coins that died or were delisted are missing, which flatters long-biased results. Read the result with a haircut.
// Writes data/rrdt2.json (local, not part of the desk).
'use strict';
const fs = require('fs'); const path = require('path');
const D = require('./dtrend.js'); const DAY = 864e5;
const COINS = ['BNB', 'XRP', 'ADA', 'DOGE', 'LTC', 'LINK', 'TRX', 'SOL'];
async function load(c) { const out = []; let t = Date.UTC(2017, 8, 1); while (t < Date.now()) { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${c}USDT&interval=1d&startTime=${t}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error('binance ' + r.status); const k = await r.json(); if (!k.length) break; for (const x of k) out.push({ t: x[0], h: +x[2], l: +x[3], c: +x[4] }); t = k[k.length - 1][0] + DAY; await new Promise((q) => setTimeout(q, 300)); }
  const today = Math.floor(Date.now() / DAY) * DAY; return out.filter((b) => b.t < today); }
(async () => {
  const res = { generatedAt: Date.now(), coins: {}, portfolio: {} }; const series = {};
  for (const c of [...COINS, 'BTC', 'ETH']) { const sym = c + 'USD'; let bars; try { bars = await load(c); } catch (e) { res.coins[c] = { error: e.message }; continue; }
    if (bars.length < 1095) { res.coins[c] = { error: 'only ' + bars.length + ' days' }; continue; }
    const C = bars.map((b) => b.c), H = bars.map((b) => b.h), L = bars.map((b) => b.l); const half = Math.floor(C.length / 2); series[c] = {}; res.coins[c] = { from: bars[0].t, days: bars.length, rules: {} };
    for (const name of ['tsmom60', 'donch55']) { const pos = D.RULES[name](C, H, L); const x = D.scaled(sym, pos, C); const all = D.stat(x.net.map((q) => q.ret), 365), h1 = D.stat(x.net.filter((q) => q.i < half).map((q) => q.ret), 365), h2 = D.stat(x.net.filter((q) => q.i >= half).map((q) => q.ret), 365);
      const flips = pos.reduce((a, p, i) => a + (i && p !== pos[i - 1] ? 1 : 0), 0) || 1; const avgHold = Math.max(2, C.length / flips); const ctl = D.ctlSharpes(sym, C, avgHold, 300); const p95 = ctl[Math.floor(ctl.length * 0.95)];
      res.coins[c].rules[name] = { sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1: h1.sharpe, h2: h2.sharpe, p95, tradesPerYear: flips / (C.length / 365), pass: all.t > 2.5 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > p95 };
      series[c][name] = x.net.map((q) => ({ t: bars[q.i].t, ret: q.ret })); } }
  for (const name of ['tsmom60', 'donch55']) { const byT = new Map(); for (const s of Object.values(series)) for (const q of s[name]) { const e = byT.get(q.t) || []; e.push(q.ret); byT.set(q.t, e); }
    const ts = [...byT.keys()].sort((a, b) => a - b); const r = ts.map((t) => byT.get(t).reduce((a, v) => a + v, 0) / byT.get(t).length); const half = Math.floor(r.length / 2); const a = D.stat(r, 365), h1 = D.stat(r.slice(0, half), 365), h2 = D.stat(r.slice(half), 365);
    const yrs = {}; ts.forEach((t, i) => { const y = new Date(t).getUTCFullYear(); (yrs[y] = yrs[y] || []).push(r[i]); });
    res.portfolio[name] = { coins: Object.keys(series), sharpe: a.sharpe, t: a.t, annPct: a.ann, ddPct: a.dd, h1: h1.sharpe, h2: h2.sharpe, byYear: Object.fromEntries(Object.entries(yrs).map(([y, v]) => [y, +(v.reduce((s, x) => s + x, 0) * 100).toFixed(1)])), pass: a.t > 2.5 && a.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 }; }
  fs.writeFileSync(path.join(__dirname, 'data', 'rrdt2.json'), JSON.stringify(res)); console.log('done');
})().catch((e) => { console.error(e); process.exit(1); });
