// Batch 5, written down BEFORE any result: MULTI-MARKET DAILY TREND FOLLOWING (the CTA-style approach). No tuning after the first run.
// Markets: BTCUSD, ETHUSD (Binance daily bars, as far back as available, ~2017/18 onward) and XAUUSD, EURUSD, GBPUSD, USDJPY (daily bars built from the cached
// Dukascopy 1-minute data = last 24 months only, so these have LOW statistical power; long history for them is blocked by the Dukascopy rate limit).
// Rules (signal on the close of day t, position held over day t+1, no look-ahead; long/short):
//   tsmom60, tsmom120 : sign(close / close[-LB] - 1)          sma50_200 : sign(SMA50 - SMA200)
//   donch55           : long after a close above the prior 55-day high, short after a close below the prior 55-day low; exit/flip on the 20-day opposite extreme.
// Position scaled to 10% annual vol using the trailing 60-day vol (cap 2x). Costs per unit of position change: crypto 0.10%, gold/FX 0.02% (financing/funding NOT included).
// Portfolio = equal-weight average of the vol-scaled positions across the markets that have data on that day.
// CONTROL: random-sign strategy with the same average holding time (300 draws): a rule needs a Sharpe above the 95th percentile of the controls on the same market.
// PASS (per rule, per market or portfolio): t > 2.5 (4 rules tested), Sharpe > 0.4, both halves of the sample positive, and above the 95th control percentile.
// Writes data/rrdt.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
const DAY = 864e5;
const RULES = {
  tsmom60: (C) => C.map((c, i) => (i >= 60 ? Math.sign(c / C[i - 60] - 1) : 0)),
  tsmom120: (C) => C.map((c, i) => (i >= 120 ? Math.sign(c / C[i - 120] - 1) : 0)),
  sma50_200: (C) => { const m = (i, n) => { let s = 0; for (let k = i - n + 1; k <= i; k++) s += C[k]; return s / n; }; return C.map((c, i) => (i >= 199 ? Math.sign(m(i, 50) - m(i, 200)) : 0)); },
  donch55: (C, H, L) => { const out = []; let pos = 0; for (let i = 0; i < C.length; i++) { if (i >= 55) { let hi = -Infinity, lo = Infinity, h20 = -Infinity, l20 = Infinity; for (let k = i - 55; k < i; k++) { hi = Math.max(hi, H[k]); lo = Math.min(lo, L[k]); } for (let k = i - 20; k < i; k++) { h20 = Math.max(h20, H[k]); l20 = Math.min(l20, L[k]); }
    if (C[i] > hi) pos = 1; else if (C[i] < lo) pos = -1; else if (pos === 1 && C[i] < l20) pos = 0; else if (pos === -1 && C[i] > h20) pos = 0; } out.push(pos); } return out; },
};
const COST = { BTCUSD: 0.001, ETHUSD: 0.001, XAUUSD: 0.0002, EURUSD: 0.0002, GBPUSD: 0.0002, USDJPY: 0.0002 };
const stat = (r, ppy) => { const n = r.length; if (n < 30) return { n, sharpe: 0, t: 0, ann: 0, dd: 0 }; const m = r.reduce((a, x) => a + x, 0) / n; const v = r.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1); const sd = Math.sqrt(v) || 1e-12;
  let eq = 1, pk = 1, dd = 0; for (const x of r) { eq *= 1 + x; pk = Math.max(pk, eq); dd = Math.max(dd, 1 - eq / pk); } return { n, sharpe: m / sd * Math.sqrt(ppy), t: m / (sd / Math.sqrt(n)), ann: m * ppy * 100, dd: dd * 100 }; };
function scaled(sym, pos, C) { // vol-scaled position series (target 10% annual vol), and net daily returns after costs
  const r = C.map((c, i) => (i ? c / C[i - 1] - 1 : 0)); const pp = ['XAUUSD', 'EURUSD', 'GBPUSD', 'USDJPY'].includes(sym) ? 260 : 365; const w = []; const net = [];
  for (let i = 0; i < C.length; i++) { let vol = 0; if (i >= 61) { let s = 0, s2 = 0; for (let k = i - 59; k <= i; k++) { s += r[k]; s2 += r[k] * r[k]; } vol = Math.sqrt(Math.max(s2 / 60 - (s / 60) ** 2, 0)) * Math.sqrt(pp); }
    w.push(vol > 0 ? Math.min(2, 0.10 / vol) * pos[i] : 0); }
  for (let i = 1; i < C.length; i++) net.push({ i, ret: w[i - 1] * r[i] - (COST[sym] ?? 0.0015) * Math.abs(w[i - 1] - (i >= 2 ? w[i - 2] : 0)), turn: Math.abs(w[i - 1] - (i >= 2 ? w[i - 2] : 0)) });
  return { w, net, pp };
}
function ctlSharpes(sym, C, avgHold, seeds) { const out = []; for (let s = 1; s <= seeds; s++) { let rs = s * 7919 + 13; const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; }; let p = 1; const pos = C.map(() => { if (rnd() < 1 / avgHold) p = -p; return p; }); const x = scaled(sym, pos, C); out.push(stat(x.net.map((q) => q.ret), x.pp).sharpe); } return out.sort((a, b) => a - b); }
async function loadCrypto(sym) { const sy = sym === 'BTCUSD' ? 'BTCUSDT' : 'ETHUSDT'; const out = []; let t = Date.UTC(2017, 8, 1); const now = Date.now();
  while (t < now) { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sy}&interval=1d&startTime=${t}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error('binance ' + r.status); const k = await r.json(); if (!k.length) break; for (const x of k) out.push({ t: x[0], h: +x[2], l: +x[3], c: +x[4] }); t = k[k.length - 1][0] + DAY; await new Promise((q) => setTimeout(q, 300)); }
  const today = Math.floor(now / DAY) * DAY; return out.filter((b) => b.t < today); }
async function loadCached(sym) { const { day } = require('./lib/data'); const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24); const out = [];
  for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) { let bars = []; try { bars = await day(sym, new Date(d), { cacheOnly: true }); } catch {} if (bars.length < 60) continue; out.push({ t: +d, h: Math.max(...bars.map((b) => b.bh)), l: Math.min(...bars.map((b) => b.bl)), c: bars[bars.length - 1].bc }); } return out; }
module.exports = { RULES, scaled, stat, ctlSharpes, loadCrypto };
if (require.main === module) (async () => {
  const DATA = path.join(__dirname, 'data'); fs.mkdirSync(DATA, { recursive: true }); const res = { generatedAt: Date.now(), markets: {}, portfolio: {} }; const series = {};
  for (const sym of ['BTCUSD', 'ETHUSD', 'XAUUSD', 'EURUSD', 'GBPUSD', 'USDJPY']) {
    let bars = []; try { bars = sym.endsWith('USD') && (sym === 'BTCUSD' || sym === 'ETHUSD') ? await loadCrypto(sym) : await loadCached(sym); } catch (e) { res.markets[sym] = { error: String(e.message || e) }; continue; }
    if (bars.length < 250) { res.markets[sym] = { error: 'only ' + bars.length + ' daily bars', n: bars.length }; continue; }
    const C = bars.map((b) => b.c), H = bars.map((b) => b.h), L = bars.map((b) => b.l); const half = Math.floor(C.length / 2); const bh = stat(C.map((c, i) => (i ? c / C[i - 1] - 1 : 0)).slice(1), sym === 'BTCUSD' || sym === 'ETHUSD' ? 365 : 260);
    const M = { from: bars[0].t, to: bars[bars.length - 1].t, days: bars.length, buyHold: bh, rules: {} }; series[sym] = { bars, rules: {} };
    for (const [name, f] of Object.entries(RULES)) {
      const pos = f(C, H, L); const x = scaled(sym, pos, C); const all = stat(x.net.map((q) => q.ret), x.pp), h1 = stat(x.net.filter((q) => q.i < half).map((q) => q.ret), x.pp), h2 = stat(x.net.filter((q) => q.i >= half).map((q) => q.ret), x.pp);
      const flips = pos.reduce((a, p, i) => a + (i && p !== pos[i - 1] ? 1 : 0), 0) || 1; const avgHold = Math.max(2, C.length / flips); const ctl = ctlSharpes(sym, C, avgHold, 300); const p95 = ctl[Math.floor(ctl.length * 0.95)], med = ctl[Math.floor(ctl.length / 2)];
      const years = {}; for (const q of x.net) { const y = new Date(bars[q.i].t).getUTCFullYear(); (years[y] = years[y] || []).push(q.ret); }
      const byYear = Object.fromEntries(Object.entries(years).map(([y, r]) => [y, +(r.reduce((a, v) => a + v, 0) * 100).toFixed(1)]));
      M.rules[name] = { sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, avgHold, ctlMedian: med, ctlP95: p95, byYear, pass: all.t > 2.5 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 && all.sharpe > p95 };
      series[sym].rules[name] = x.net.map((q) => ({ t: bars[q.i].t, ret: q.ret }));
    }
    res.markets[sym] = M;
  }
  for (const name of Object.keys(RULES)) { // equal-weight portfolio of whatever markets have data that day
    const byT = new Map(); let n = 0; for (const [sym, s] of Object.entries(series)) { n++; for (const q of s.rules[name]) { const e = byT.get(q.t) || []; e.push(q.ret); byT.set(q.t, e); } }
    const ts = [...byT.keys()].sort((a, b) => a - b); const r = ts.map((t) => byT.get(t).reduce((a, v) => a + v, 0) / byT.get(t).length); const half = Math.floor(r.length / 2);
    const all = stat(r, 365), h1 = stat(r.slice(0, half), 365), h2 = stat(r.slice(half), 365); const years = {}; ts.forEach((t, i) => { const y = new Date(t).getUTCFullYear(); (years[y] = years[y] || []).push(r[i]); });
    res.portfolio[name] = { markets: Object.keys(series), days: r.length, sharpe: all.sharpe, t: all.t, annPct: all.ann, ddPct: all.dd, h1Sharpe: h1.sharpe, h2Sharpe: h2.sharpe, byYear: Object.fromEntries(Object.entries(years).map(([y, a]) => [y, +(a.reduce((s, v) => s + v, 0) * 100).toFixed(1)])),
      pass: all.t > 2.5 && all.sharpe > 0.4 && h1.sharpe > 0 && h2.sharpe > 0 };
  }
  fs.writeFileSync(path.join(DATA, 'rrdt.json'), JSON.stringify(res)); console.log('done');
})().catch((e) => { console.error(e); process.exit(1); });
