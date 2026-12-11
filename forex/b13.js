// Batch 13, written down BEFORE any result, no tuning afterwards. Goal set by the owner: a rule that trades about 1-2 times per day. Nothing here touches paper trading.
// Idea: do NOT speed the rule up (every faster rule failed on costs). Instead run the one rule family that held up (Donchian 20/10 + ADX(14) > 22 + EMA200 trend, batch 12) on MORE markets:
// the 10 coins of the cross-coin test (BTC ETH BNB XRP ADA DOGE LTC LINK TRX SOL). Exactly the batch-12 rule and code path: signal on a closed bar, entry next open, stop 2 x ATR(14),
// exit next open after a close beyond the opposite 10-bar band, one position per coin.
// Two tests: T4 = all 10 coins on 4h bars, T1 = all 10 coins on 1h bars. Data: Binance spot 1h bars from 2020-01 (later for coins listed later), 4h built from 1h.
// Cost per round trip: 0.10% for BTC/ETH, 0.20% for the other 8 (wider spreads on small coins; funding not included). Each trade risks 1 unit (1R).
// The trades of different coins overlap and move together, so the t-stat is NOT taken per trade. It is taken on the portfolio's DAILY R (sum of R of trades closed that UTC day, zero on days without a close).
// PASS needs ALL of: t of daily R > 2.8; mean daily R > 0 in both halves of the days; at least 250 trades per year; at least 7 of 10 coins with a positive mean R.
// Also reported: trades per day, max open positions at once, worst drawdown in R (needed to size the risk per trade), zero-cost result, per-coin table. Known bias: the 10 coins are today's survivors. Writes data/rrb13.json.
'use strict';
const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const DATA = path.join(__dirname, 'data'); const H = 36e5, DAY = 864e5;
const COINS = ['BTC', 'ETH', 'BNB', 'XRP', 'ADA', 'DOGE', 'LTC', 'LINK', 'TRX', 'SOL'];
async function load1h(c) { const cf = path.join(DATA, 'cache', `b13-${c}-1h.json.gz`); try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(cf))); } catch {}
  const out = []; let t = Date.UTC(2020, 0, 1); const now = Date.now();
  while (t < now) { let r; for (let a = 0; a < 5; a++) { try { r = await (await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${c}USDT&interval=1h&startTime=${t}&limit=1000`, { signal: AbortSignal.timeout(20000) })).json(); if (Array.isArray(r)) break; } catch {} await new Promise((ok) => setTimeout(ok, 1500 * (a + 1))); }
    if (!Array.isArray(r) || !r.length) break; for (const k of r) out.push({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] }); t = r[r.length - 1][0] + H; if (r.length < 1000) break; }
  fs.writeFileSync(cf, zlib.gzipSync(JSON.stringify(out))); return out; }
function agg(bars, ms) { const out = []; let cur = null; for (const b of bars) { const k = Math.floor(b.t / ms) * ms; if (!cur || cur.t !== k) { cur = { t: k, o: b.o, h: b.h, l: b.l, c: b.c }; out.push(cur); } else { if (b.h > cur.h) cur.h = b.h; if (b.l < cur.l) cur.l = b.l; cur.c = b.c; } } return out; }
const ema = (C, n) => { const k = 2 / (n + 1); const o = []; let e = C[0]; for (let i = 0; i < C.length; i++) { e = i ? C[i] * k + e * (1 - k) : C[0]; o.push(i >= n ? e : null); } return o; };
function atrAdx(B, n = 14) { const atr = [], adx = []; let a = 0, pd = 0, md = 0, ax = 0, dxs = 0, cnt = 0;
  for (let i = 0; i < B.length; i++) { if (!i) { atr.push(null); adx.push(null); continue; } const b = B[i], p = B[i - 1]; const tr = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)); const up = b.h - p.h, dn = p.l - b.l; const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
    if (i <= n) { a += tr; pd += pdm; md += mdm; if (i < n) { atr.push(null); adx.push(null); continue; } } else { a = a - a / n + tr; pd = pd - pd / n + pdm; md = md - md / n + mdm; }
    atr.push(a / n); const pdi = a ? 100 * pd / a : 0, mdi = a ? 100 * md / a : 0; const dx = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
    if (cnt < n) { dxs += dx; cnt++; ax = dxs / cnt; adx.push(cnt === n ? ax : null); } else { ax = (ax * (n - 1) + dx) / n; adx.push(ax); } } return { atr, adx }; }
function donch(B, costFrac, tf) { const C = B.map((b) => b.c); const e200 = ema(C, 200); const { atr, adx } = atrAdx(B); const T = []; let pos = null;
  const hh = (i, n) => { let m = -Infinity; for (let k = i - n; k < i; k++) if (B[k].h > m) m = B[k].h; return m; }, ll = (i, n) => { let m = Infinity; for (let k = i - n; k < i; k++) if (B[k].l < m) m = B[k].l; return m; };
  const done = (px, t) => { const g = (px - pos.e) * pos.d; T.push({ t0: pos.t0, t1: t, r0: g / pos.risk, r: (g - costFrac * pos.e) / pos.risk }); pos = null; };
  for (let i = 220; i < B.length - 1; i++) { const b = B[i];
    if (pos && i > pos.i) { if (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl) { done(pos.d > 0 ? Math.min(pos.sl, b.o) : Math.max(pos.sl, b.o), b.t); } else if (pos.d > 0 ? b.c < ll(i, 10) : b.c > hh(i, 10)) { done(B[i + 1].o, B[i + 1].t); continue; } }
    if (!pos && adx[i] != null && e200[i] != null && adx[i] > 22) { const d = b.c > hh(i, 20) && b.c > e200[i] ? 1 : b.c < ll(i, 20) && b.c < e200[i] ? -1 : 0; if (d && atr[i] > 0) { const e = B[i + 1].o, risk = 2 * atr[i]; pos = { d, e, risk, sl: e - d * risk, i, t0: B[i + 1].t }; } } }
  return T; }
const mean = (x) => x.reduce((a, v) => a + v, 0) / (x.length || 1);
function port(per, key) { const all = []; for (const c of Object.keys(per)) for (const t of per[c]) all.push({ c, ...t }); all.sort((a, b) => a.t1 - b.t1); if (!all.length) return { n: 0, pass: false };
  const d0 = Math.floor(Math.min(...all.map((t) => t.t0)) / DAY), d1 = Math.floor(all[all.length - 1].t1 / DAY); const days = new Array(d1 - d0 + 1).fill(0), days0 = new Array(d1 - d0 + 1).fill(0);
  for (const t of all) { days[Math.floor(t.t1 / DAY) - d0] += t[key]; days0[Math.floor(t.t1 / DAY) - d0] += t.r0; }
  const m = mean(days), sd = Math.sqrt(days.reduce((a, v) => a + (v - m) ** 2, 0) / (days.length - 1)), h = Math.floor(days.length / 2); let eq = 0, pk = 0, dd = 0; for (const v of days) { eq += v; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  const ev = []; for (const t of all) { ev.push([t.t0, 1]); ev.push([t.t1, -1]); } ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]); let o = 0, mo = 0; for (const e of ev) { o += e[1]; mo = Math.max(mo, o); }
  const yrs = days.length / 365; const coins = {}; for (const c of Object.keys(per)) { const r = per[c].map((t) => t[key]); coins[c] = { n: r.length, meanR: mean(r), winPct: 100 * r.filter((x) => x > 0).length / (r.length || 1), totalR: r.reduce((a, v) => a + v, 0) }; }
  const pos = Object.values(coins).filter((x) => x.meanR > 0).length; const byYear = {}; for (const t of all) { const y = new Date(t.t1).getUTCFullYear(); byYear[y] = (byYear[y] || 0) + t[key]; }
  const r = all.map((t) => t[key]); const res = { n: all.length, years: yrs, tradesPerYear: all.length / yrs, tradesPerDay: all.length / days.length, winPct: 100 * r.filter((x) => x > 0).length / r.length, meanR: mean(r), totalR: eq, tDaily: m / (sd / Math.sqrt(days.length)), h1DailyR: mean(days.slice(0, h)), h2DailyR: mean(days.slice(h)), maxDrawdownR: dd, maxOpen: mo, coinsPositive: pos, zeroCostMeanR: mean(all.map((t) => t.r0)), byYear, coins };
  res.pass = res.tDaily > 2.8 && res.h1DailyR > 0 && res.h2DailyR > 0 && res.tradesPerYear >= 250 && pos >= 7; return res; }
(async () => { const res = { generatedAt: Date.now(), tests: {} }; const p1 = {}, p4 = {};
  for (const c of COINS) { const h1 = await load1h(c); const cost = c === 'BTC' || c === 'ETH' ? 0.001 : 0.002; p1[c] = donch(h1, cost); p4[c] = donch(agg(h1, 4 * H), cost); console.error(c, h1.length, new Date(h1[0].t).toISOString().slice(0, 10)); }
  res.tests.T4_10coins_4h = port(p4, 'r'); res.tests.T1_10coins_1h = port(p1, 'r'); fs.writeFileSync(path.join(DATA, 'rrb13.json'), JSON.stringify(res, null, 1)); const f = (x, d = 2) => x.toFixed(d);
  for (const [k, v] of Object.entries(res.tests)) { console.log(`${v.pass ? 'PASS' : 'FAIL'} ${k}: n=${v.n} perYear=${f(v.tradesPerYear, 0)} perDay=${f(v.tradesPerDay)} win=${f(v.winPct, 1)}% meanR=${f(v.meanR, 3)} zeroCost=${f(v.zeroCostMeanR, 3)} totalR=${f(v.totalR, 0)} tDaily=${f(v.tDaily)} h1=${f(v.h1DailyR, 3)} h2=${f(v.h2DailyR, 3)} maxDD=${f(v.maxDrawdownR, 1)}R maxOpen=${v.maxOpen} coins+=${v.coinsPositive}/10`);
    console.log('  years: ' + Object.entries(v.byYear).map(([y, r]) => `${y} ${f(r, 0)}R`).join(' | ')); console.log('  coins: ' + Object.entries(v.coins).map(([c, x]) => `${c} n${x.n} ${f(x.meanR, 2)}R`).join(' | ')); }
})().catch((e) => { console.error(e); process.exit(1); });
