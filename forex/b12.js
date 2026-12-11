// Batch 12, written down BEFORE any result, no tuning afterwards. Four rule sets from a list the owner pasted (2026-12-11). Nothing here touches paper trading.
// Every trade: signal on a closed bar, entry at the NEXT bar's open, stop checked before target inside a bar, one position at a time per test. Result per trade in R (R = distance entry -> initial stop), after cost.
//
// C1 Donchian+ADX trend (BTC, ETH; 1h and 4h): long when close > highest high of the previous 20 bars AND close > EMA200 AND ADX(14) > 22; short mirrored.
//    Initial stop 2 x ATR(14). Exit at the next open after a close beyond the opposite 10-bar Donchian band (close < lowest low of previous 10 bars for a long).
// C2 Bollinger+RSI reversion (BTC, ETH; 15m and 1h): bar A closes below the lower band (20, 2.2) with RSI(14) < 30; the next bar B closes back above the lower band and is bullish; ADX(14) < 20 on bar B. Short mirrored (RSI > 70).
//    Stop 1.5 x ATR(14) from entry. Target = the 20-SMA as it stands on bar B (skipped when the target is not beyond the entry). Time exit after 96 bars (not in the pasted rule; needed so a trade cannot hang forever).
// Crypto data: Binance spot 15m bars from 2020-01, aggregated to 1h/4h. Cost 0.10% of notional per round trip (taker fees + slippage; funding not included). Zero-cost result also reported.
//
// G1 Asian range breakout (gold, 15m): Asian range = high/low of 21:00-06:00 UTC (02:30-11:30 IST). Day skipped when the range is < $4 or > $20 (as pasted).
//    From 07:00 UTC (12:30 IST) to 17:00 UTC: long when a 15m bar closes above the Asian high and that close is above the 1h EMA200 (completed 1h bars only); short mirrored. Max 1 trade per direction per day.
//    Stop = 1.5 x ATR(14, 15m), at least $4. Target 2R. Also reported WITHOUT the $4-$20 range filter (the filter was written for a much lower gold price) - labelled, not used for the verdict.
// G2 VWAP pullback (gold, 5m): window 07:00-17:00 UTC. VWAP anchored at 07:00 UTC. Long when the last completed 1h close > 1h EMA50, the bar's low or the previous bar's low touched VWAP, RSI(14) of the previous bar is 40-45,
//    the bar is bullish, closes above VWAP and its activity > 1.2 x the 20-bar average. Short mirrored (RSI 55-60). Stop = lowest low of the last 10 bars minus 1 x ATR(14). Target 2R.
// Gold data: PAXGUSDT 1-minute bars from Binance (proxy for spot gold, 2020-08-28 to now; thinner than real gold in quiet hours). The cache has no traded volume, only the trade COUNT per minute, so VWAP and the
//    "volume" filter use trade count as the weight. Cost $0.30 per oz per round trip (spread + commission). NOT TESTED: the news pause (no calendar data here) and the spread guard (no historical spreads).
//
// 8 crypto tests + 2 gold tests = 10. PASS needs ALL of: at least 100 trades, t-stat of the mean R > 2.8, mean R > 0 in BOTH halves of the trade list. Writes data/rrb12.json.
'use strict';
const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const DATA = path.join(__dirname, 'data');
const M = 60e3, H = 36e5;
async function load15(sy) { const cf = path.join(DATA, 'cache', `b12-${sy}-15m.json.gz`); try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(cf))); } catch {}
  const out = []; let t = Date.UTC(2020, 0, 1); const now = Date.now();
  while (t < now) { let r; for (let a = 0; a < 5; a++) { try { r = await (await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sy}&interval=15m&startTime=${t}&limit=1000`, { signal: AbortSignal.timeout(20000) })).json(); if (Array.isArray(r)) break; } catch {} await new Promise((ok) => setTimeout(ok, 1500 * (a + 1))); }
    if (!Array.isArray(r) || !r.length) break; for (const k of r) out.push({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }); t = r[r.length - 1][0] + 15 * M; if (r.length < 1000) break; }
  fs.writeFileSync(cf, zlib.gzipSync(JSON.stringify(out))); return out; }
function agg(bars, ms) { const out = []; let cur = null; for (const b of bars) { const k = Math.floor(b.t / ms) * ms; if (!cur || cur.t !== k) { cur = { t: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 }; out.push(cur); } else { if (b.h > cur.h) cur.h = b.h; if (b.l < cur.l) cur.l = b.l; cur.c = b.c; cur.v += b.v || 0; } } return out; }
const ema = (C, n) => { const k = 2 / (n + 1); const o = []; let e = C[0]; for (let i = 0; i < C.length; i++) { e = i ? C[i] * k + e * (1 - k) : C[0]; o.push(i >= n ? e : null); } return o; };
function atrAdx(B, n = 14) { const atr = [], adx = []; let a = 0, pd = 0, md = 0, ax = 0, dxs = 0, cnt = 0;
  for (let i = 0; i < B.length; i++) { if (!i) { atr.push(null); adx.push(null); continue; } const b = B[i], p = B[i - 1]; const tr = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)); const up = b.h - p.h, dn = p.l - b.l; const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
    if (i <= n) { a += tr; pd += pdm; md += mdm; if (i < n) { atr.push(null); adx.push(null); continue; } } else { a = a - a / n + tr; pd = pd - pd / n + pdm; md = md - md / n + mdm; }
    atr.push(a / n); const pdi = a ? 100 * pd / a : 0, mdi = a ? 100 * md / a : 0; const dx = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
    if (cnt < n) { dxs += dx; cnt++; ax = dxs / cnt; adx.push(cnt === n ? ax : null); } else { ax = (ax * (n - 1) + dx) / n; adx.push(ax); } } return { atr, adx }; }
function rsi(C, n = 14) { const o = [null]; let g = 0, l = 0; for (let i = 1; i < C.length; i++) { const d = C[i] - C[i - 1]; const u = Math.max(d, 0), dd = Math.max(-d, 0); if (i <= n) { g += u / n; l += dd / n; o.push(i === n ? 100 - 100 / (1 + (l ? g / l : 1e9)) : null); } else { g = (g * (n - 1) + u) / n; l = (l * (n - 1) + dd) / n; o.push(100 - 100 / (1 + (l ? g / l : 1e9))); } } return o; }
function summ(R, R0) { const n = R.length; if (!n) return { n: 0, pass: false }; const st = (x) => { const m = x.reduce((a, v) => a + v, 0) / x.length; const sd = Math.sqrt(x.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, x.length - 1)) || 1e-12; return { m, t: m / (sd / Math.sqrt(x.length)) }; };
  const a = st(R), h = Math.floor(n / 2), h1 = n > 3 ? st(R.slice(0, h)).m : 0, h2 = n > 3 ? st(R.slice(h)).m : 0; const gw = R.filter((x) => x > 0).reduce((s, x) => s + x, 0), gl = -R.filter((x) => x <= 0).reduce((s, x) => s + x, 0);
  return { n, winPct: 100 * R.filter((x) => x > 0).length / n, meanR: a.m, t: a.t, pf: gl ? gw / gl : null, totalR: a.m * n, h1MeanR: h1, h2MeanR: h2, zeroCostMeanR: R0 ? st(R0).m : null, pass: n >= 100 && a.t > 2.8 && h1 > 0 && h2 > 0 }; }

function donch(B, costFrac) { const C = B.map((b) => b.c); const e200 = ema(C, 200); const { atr, adx } = atrAdx(B); const R = [], R0 = []; let pos = null;
  const hh = (i, n) => { let m = -Infinity; for (let k = i - n; k < i; k++) if (B[k].h > m) m = B[k].h; return m; }, ll = (i, n) => { let m = Infinity; for (let k = i - n; k < i; k++) if (B[k].l < m) m = B[k].l; return m; };
  const done = (px) => { const g = (px - pos.e) * pos.d; R0.push(g / pos.risk); R.push((g - costFrac * pos.e) / pos.risk); pos = null; };
  for (let i = 220; i < B.length - 1; i++) { const b = B[i];
    if (pos && i > pos.i) { if (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl) { done(pos.d > 0 ? Math.min(pos.sl, b.o) : Math.max(pos.sl, b.o)); } else if (pos.d > 0 ? b.c < ll(i, 10) : b.c > hh(i, 10)) { done(B[i + 1].o); continue; } }
    if (!pos && adx[i] != null && e200[i] != null && adx[i] > 22) { const d = b.c > hh(i, 20) && b.c > e200[i] ? 1 : b.c < ll(i, 20) && b.c < e200[i] ? -1 : 0; if (d) { const e = B[i + 1].o, risk = 2 * atr[i]; pos = { d, e, risk, sl: e - d * risk, i: i }; } } }
  return summ(R, R0); }
function bbrsi(B, costFrac) { const C = B.map((b) => b.c); const { atr, adx } = atrAdx(B); const rs = rsi(C); const R = [], R0 = []; let pos = null; const sma = [], sd = [];
  for (let i = 0; i < C.length; i++) { if (i < 19) { sma.push(null); sd.push(null); continue; } let s = 0; for (let k = i - 19; k <= i; k++) s += C[k]; const m = s / 20; let v = 0; for (let k = i - 19; k <= i; k++) v += (C[k] - m) ** 2; sma.push(m); sd.push(Math.sqrt(v / 20)); }
  const done = (px) => { const g = (px - pos.e) * pos.d; R0.push(g / pos.risk); R.push((g - costFrac * pos.e) / pos.risk); pos = null; };
  for (let i = 40; i < B.length - 1; i++) { const b = B[i];
    if (pos && i > pos.i) { if (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl) done(pos.d > 0 ? Math.min(pos.sl, b.o) : Math.max(pos.sl, b.o)); else if (pos.d > 0 ? b.h >= pos.tp : b.l <= pos.tp) done(pos.tp); else if (i - pos.i >= 96) { done(B[i + 1].o); continue; } }
    if (!pos && adx[i] != null && adx[i] < 20 && rs[i - 1] != null) { const a = B[i - 1]; const lo = sma[i] - 2.2 * sd[i], up = sma[i] + 2.2 * sd[i], loA = sma[i - 1] - 2.2 * sd[i - 1], upA = sma[i - 1] + 2.2 * sd[i - 1];
      const d = a.c < loA && rs[i - 1] < 30 && b.c > lo && b.c > b.o ? 1 : a.c > upA && rs[i - 1] > 70 && b.c < up && b.c < b.o ? -1 : 0;
      if (d) { const e = B[i + 1].o, risk = 1.5 * atr[i], tp = sma[i]; if ((tp - e) * d > 0) pos = { d, e, risk, sl: e - d * risk, tp, i: i + 1 - 1 }; } } }
  return summ(R, R0); }

function loadGold() { const m = new Map(); for (const f of ['paxg-1m-2019-10-01.json.gz', 'paxg-1m.json.gz']) { try { for (const b of JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA, 'cache', f))))) m.set(b.t, { t: b.t, o: (b.bo + b.ao) / 2, h: (b.bh + b.ah) / 2, l: (b.bl + b.al) / 2, c: (b.bc + b.ac) / 2, v: b.nt || 1 }); } catch (e) { console.error('gold cache missing: ' + f); } } return [...m.values()].sort((a, b) => a.t - b.t); }
function h1Filter(H1, n) { const e = ema(H1.map((b) => b.c), n); const T = H1.map((b) => b.t); return (t) => { let lo = 0, hi = T.length - 1, k = -1; const lim = t - H; while (lo <= hi) { const mid = (lo + hi) >> 1; if (T[mid] <= lim) { k = mid; lo = mid + 1; } else hi = mid - 1; } return k >= 0 && e[k] != null ? { c: H1[k].c, e: e[k] } : null; }; } // last 1h bar that is fully closed at time t
function goldBreak(B15, H1, useRange, cost) { const f = h1Filter(H1, 200); const { atr } = atrAdx(B15); const R = [], R0 = []; let pos = null, day = null, hi = -Infinity, lo = Infinity, took = {}, days = 0, skipped = 0, counted = null;
  const done = (px) => { const g = (px - pos.e) * pos.d; R0.push(g / pos.risk); R.push((g - cost) / pos.risk); pos = null; };
  for (let i = 20; i < B15.length - 1; i++) { const b = B15[i]; const hr = (b.t % 864e5) / H; const dk = Math.floor((b.t + 3 * H) / 864e5); // session day starts 21:00 UTC
    if (dk !== day) { day = dk; hi = -Infinity; lo = Infinity; took = {}; }
    if (hr >= 21 || hr < 6) { if (b.h > hi) hi = b.h; if (b.l < lo) lo = b.l; }
    if (pos && i > pos.i) { if (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl) done(pos.d > 0 ? Math.min(pos.sl, b.o) : Math.max(pos.sl, b.o)); else if (pos.d > 0 ? b.h >= pos.tp : b.l <= pos.tp) done(pos.tp); }
    if (hr >= 7 && hr < 17 && hi > lo) { if (counted !== dk) { counted = dk; days++; if (hi - lo < 4 || hi - lo > 20) skipped++; }
      if (useRange && (hi - lo < 4 || hi - lo > 20)) continue; if (pos || atr[i] == null) continue; const q = f(b.t + 15 * M); if (!q) continue;
      const d = b.c > hi && b.c > q.e && !took[1] ? 1 : b.c < lo && b.c < q.e && !took[-1] ? -1 : 0;
      if (d) { took[d] = 1; const e = B15[i + 1].o, risk = Math.max(4, 1.5 * atr[i]); pos = { d, e, risk, sl: e - d * risk, tp: e + d * 2 * risk, i }; } } }
  return { ...summ(R, R0), days, daysOutsideRange: skipped }; }
function goldVwap(B5, H1, cost) { const f = h1Filter(H1, 50); const { atr } = atrAdx(B5); const rs = rsi(B5.map((b) => b.c)); const R = [], R0 = []; let pos = null, pv = 0, vv = 0, vd = null; const vw = new Array(B5.length).fill(null);
  for (let i = 0; i < B5.length; i++) { const b = B5[i]; const hr = (b.t % 864e5) / H, dk = Math.floor(b.t / 864e5); if (hr >= 7 && hr < 17) { if (vd !== dk) { vd = dk; pv = 0; vv = 0; } pv += (b.h + b.l + b.c) / 3 * b.v; vv += b.v; vw[i] = vv ? pv / vv : null; } }
  const done = (px) => { const g = (px - pos.e) * pos.d; R0.push(g / pos.risk); R.push((g - cost) / pos.risk); pos = null; };
  for (let i = 30; i < B5.length - 1; i++) { const b = B5[i], p = B5[i - 1];
    if (pos && i > pos.i) { if (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl) done(pos.d > 0 ? Math.min(pos.sl, b.o) : Math.max(pos.sl, b.o)); else if (pos.d > 0 ? b.h >= pos.tp : b.l <= pos.tp) done(pos.tp); }
    if (pos || vw[i] == null || vw[i - 1] == null || atr[i] == null || rs[i - 1] == null) continue; const q = f(b.t + 5 * M); if (!q) continue; let av = 0; for (let k = i - 20; k < i; k++) av += B5[k].v; av /= 20; if (!(b.v > 1.2 * av)) continue;
    const d = q.c > q.e && (b.l <= vw[i] || p.l <= vw[i - 1]) && rs[i - 1] >= 40 && rs[i - 1] <= 45 && b.c > b.o && b.c > vw[i] ? 1 : q.c < q.e && (b.h >= vw[i] || p.h >= vw[i - 1]) && rs[i - 1] >= 55 && rs[i - 1] <= 60 && b.c < b.o && b.c < vw[i] ? -1 : 0;
    if (d) { const e = B5[i + 1].o; let sw = d > 0 ? Infinity : -Infinity; for (let k = i - 9; k <= i; k++) sw = d > 0 ? Math.min(sw, B5[k].l) : Math.max(sw, B5[k].h); const sl = sw - d * atr[i]; const risk = (e - sl) * d; if (risk > 0) pos = { d, e, risk, sl, tp: e + d * 2 * risk, i }; } }
  return summ(R, R0); }

(async () => { const res = { generatedAt: Date.now(), tests: {}, extra: {} };
  for (const [sym, sy] of [['BTC', 'BTCUSDT'], ['ETH', 'ETHUSDT']]) { const m15 = await load15(sy); const h1 = agg(m15, H), h4 = agg(m15, 4 * H); console.error(sym, m15.length, new Date(m15[0].t).toISOString().slice(0, 10));
    res.tests[`C1_donchADX_${sym}_1h`] = donch(h1, 0.001); res.tests[`C1_donchADX_${sym}_4h`] = donch(h4, 0.001); res.tests[`C2_bbRSI_${sym}_15m`] = bbrsi(m15, 0.001); res.tests[`C2_bbRSI_${sym}_1h`] = bbrsi(h1, 0.001); }
  const g = loadGold(); if (g.length) { console.error('GOLD', g.length, new Date(g[0].t).toISOString().slice(0, 10), new Date(g[g.length - 1].t).toISOString().slice(0, 10)); const g5 = agg(g, 5 * M), g15 = agg(g, 15 * M), gh = agg(g, H);
    res.tests.G1_asianBreakout_gold_15m = goldBreak(g15, gh, true, 0.3); res.extra.G1_noRangeFilter = goldBreak(g15, gh, false, 0.3); res.tests.G2_vwapPullback_gold_5m = goldVwap(g5, gh, 0.3); }
  fs.writeFileSync(path.join(DATA, 'rrb12.json'), JSON.stringify(res, null, 1));
  const f = (x, d = 2) => (x == null ? '-' : x.toFixed(d));
  for (const [k, v] of [...Object.entries(res.tests), ...Object.entries(res.extra).map(([k, v]) => ['(extra) ' + k, v])]) console.log(`${v.pass ? 'PASS' : 'FAIL'} ${k.padEnd(30)} n=${String(v.n).padStart(5)} win=${f(v.winPct, 1)}% meanR=${f(v.meanR, 3)} t=${f(v.t)} PF=${f(v.pf)} totalR=${f(v.totalR, 1)} h1=${f(v.h1MeanR, 3)} h2=${f(v.h2MeanR, 3)} zeroCost=${f(v.zeroCostMeanR, 3)}${v.days ? ` days=${v.days} outsideRange=${v.daysOutsideRange}` : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
