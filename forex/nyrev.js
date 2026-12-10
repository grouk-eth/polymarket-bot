// Research, written down BEFORE any result, no tuning afterwards. Idea from the user: after a session opens, price makes a one-sided move, then a strong 5 or 15 minute
// reversal candle appears and the market runs 100-200 pips the other way. Stop = 10 pips beyond the reversal candle. XAUUSD only (1 pip = $0.10), Dukascopy 1-minute bars.
// SESSION START S (the user said "6:30 IST", which is ambiguous, so all three readings are tested):
//   ist0630 : 01:00 UTC (literally 6:30 AM IST)    ist1830 : 13:00 UTC (6:30 PM IST)    nyopen : 09:30 New York time (DST aware)
// 1) side move: from S to S+60 min. direction d = sign(close at S+60 - open at S); only if |move| >= 1.5 x ATR14 of the 15-minute bars.
// 2) reversal candle: the first completed candle (TF = 5 or 15 min) that starts at/after S+60 and ends by S+240, goes AGAINST d, has body >= 60% of its range and range >= 1.0 x ATR14 of that TF.
// 3) entry: the next 1-minute open after the candle closes, in the reversal direction (opposite of d); one trade per day, Monday-Friday only.
// 4) stop: 10 pips ($1.00) beyond the reversal candle's extreme. Skip when the stop distance is above $8. Target: fixed 100 pips ($10, variant t100) or 200 pips ($20, variant t200). Time stop 8 h.
// Fills: buys at ask, sells at bid, stops/targets checked on the bid/ask side that would trigger them, stop wins if both hit in the same minute. Cost: ask = bid + $0.05 plus $3.50 per lot per side (= $0.07 per oz round trip).
// ADDED LATER, before its result: ny0800 = 08:00 New York time (DST aware) = the forex New York session open = 6:30 PM IST in winter, 5:30 PM IST in summer (the user's "evening NY session open"). Run with ONLY=ny0800, same rules, 4 new tests (16 in total now, threshold stays t > 3.0).
// OUT-OF-SAMPLE RUN, criteria fixed before it: ONLY=ny0800 START=2019-10-01 END=2024-12-10 (the older PAXG history, never looked at). Same rules, no tuning. Counts as confirmation only if, on that older period, the 5-minute variants have >= 100 trades, PF > 1.1, t > 2.5 and the total beats the best of their 3 controls; 15-minute variants are judged the same but need >= 60 trades.
// 3 sessions x 2 TF x 2 targets = 12 real tests. CONTROL per real test (3 seeds): same entry bar, RANDOM direction, same stop distance and target distance.
// Selection = first 75% of the period (>= 30 trades, PF > 1.1, t > 3.0 because of 12 tests), hold-out = last 25% must have return > 0 and PF > 1, and the real test must beat the best of its 3 controls on selection. PASS needs all of these.
// DATA CHANGE (decided before any result): Dukascopy answers 429 from this machine, so the 1-minute bars are PAXGUSDT from Binance (gold-backed token, tracks spot gold within ~0.5%, trades 24/7, thinner than spot in quiet hours). Rules above are unchanged; ask = bid + $0.05 as before.
// Writes data/rrnyrev.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs'); const path = require('path');
const { day } = require('./lib/data'); const { TZ } = require('./sessrng');
const DAY = 864e5, MIN = 60000;
const SESS = { ist0630: (t0) => t0 + 1 * 60 * MIN, ist1830: (t0) => t0 + 13 * 60 * MIN, ny0800: (t0) => t0 + 8 * 60 * MIN - TZ.ny(t0 + 13 * 60 * MIN), nyopen: (t0) => t0 + 9.5 * 60 * MIN - TZ.ny(t0 + 14 * 60 * MIN) };
const PIP = 0.1, BUF = 10 * PIP, MAXRISK = 8, COST = 0.05 + 0.07; // ask add-on is already in the bars; COST only used for the zero-cost diagnostics note
const agg = (bars, tf) => { const out = []; let cur = null; for (const b of bars) { const k = Math.floor(b.t / (tf * MIN)) * tf * MIN; if (!cur || cur.t !== k) { if (cur) out.push(cur); cur = { t: k, o: b.bo, h: b.bh, l: b.bl, c: b.bc, n: 0 }; } cur.h = Math.max(cur.h, b.bh); cur.l = Math.min(cur.l, b.bl); cur.c = b.bc; cur.n++; } if (cur) out.push(cur); return out; };
const atrSeries = (bars) => { const a = []; let v = null, pc = null; bars.forEach((b, i) => { const tr = pc == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)); pc = b.c; v = v == null ? tr : v + (tr - v) / 14; a.push(i >= 14 ? v : null); }); return a; };
function simulate(m1, i0, side, sl, tp) { // enter at m1[i0] open
  const e = m1[i0]; const entry = side === 'buy' ? e.ao : e.bo; const risk = Math.abs(entry - sl); if (!(risk > 0)) return null;
  const end = e.t + 480 * MIN; let exit = null, why = 'time';
  for (let i = i0; i < m1.length && m1[i].t < end; i++) { const b = m1[i];
    if (side === 'buy') { if (b.bl <= sl) { exit = sl; why = 'sl'; break; } if (b.bh >= tp) { exit = tp; why = 'tp'; break; } exit = b.bc; }
    else { if (b.ah >= sl) { exit = sl; why = 'sl'; break; } if (b.al <= tp) { exit = tp; why = 'tp'; break; } exit = b.ac; } }
  if (exit == null) return null; const gross = side === 'buy' ? exit - entry : entry - exit;
  return { t: e.t, side, entry, risk, pnl: gross - 0.07, r: (gross - 0.07) / risk, why }; // 0.07 = $3.50/lot/side commission per oz
}
const stat = (tr) => { const n = tr.length; if (!n) return { n: 0, ret: 0, pf: 0, t: 0, win: 0, avgR: 0 }; const p = tr.map((x) => x.pnl), s = p.reduce((a, b) => a + b, 0), m = s / n; const sd = Math.sqrt(p.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, n - 1)) || 1e-9;
  const gw = p.filter((x) => x > 0).reduce((a, b) => a + b, 0), gl = -p.filter((x) => x < 0).reduce((a, b) => a + b, 0); return { n, ret: s, pf: gl ? gw / gl : 99, t: m / (sd / Math.sqrt(n)), win: p.filter((x) => x > 0).length / n, avgR: tr.reduce((a, x) => a + x.r, 0) / n }; };
(async () => {
  let to = new Date(); to.setUTCHours(0, 0, 0, 0); let from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24); if (process.env.START) { from = new Date(process.env.START + 'T00:00:00Z'); to = new Date(process.env.END + 'T00:00:00Z'); }
  const DATA = path.join(__dirname, 'data'); const prog = (o) => fs.writeFileSync(path.join(DATA, 'rrnyrev-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const all = []; let miss = 0; const zlib = require('zlib'); const cf = path.join(DATA, 'cache', process.env.START ? 'paxg-1m-' + process.env.START + '.json.gz' : 'paxg-1m.json.gz');
  try { for (const b of JSON.parse(zlib.gunzipSync(fs.readFileSync(cf)))) all.push(b); } catch {
    for (let f = from.getTime(), n = 0; f < to.getTime(); f += 1000 * MIN, n++) { let k = null; for (let a = 0; a < 6 && !k; a++) { try { const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=PAXGUSDT&interval=1m&startTime=${f}&endTime=${Math.min(f + 1000 * MIN, to.getTime()) - 1}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (r.ok) k = await r.json(); else await new Promise((q) => setTimeout(q, 2000 * (a + 1))); } catch { await new Promise((q) => setTimeout(q, 2000)); } }
      if (!k) { miss++; continue; } for (const x of k) { const o = +x[1], h = +x[2], l = +x[3], c = +x[4]; all.push({ t: x[0], bo: o, bh: h, bl: l, bc: c, ao: o + 0.05, ah: h + 0.05, al: l + 0.05, ac: c + 0.05, nt: x[8] }); }
      if (n % 20 === 0) prog({ chunk: n, bars: all.length, miss }); await new Promise((q) => setTimeout(q, 200)); }
    fs.writeFileSync(cf, zlib.gzipSync(JSON.stringify(all))); }
  const t0g = all[0].t, split = from.getTime() + (to - from) * 0.75;
  const m1 = all; const idxAt = new Map(); m1.forEach((b, i) => idxAt.set(b.t, i));
  const firstIdx = (t) => { let lo = 0, hi = m1.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (m1[mid].t < t) lo = mid + 1; else hi = mid; } return lo; };
  const bars = { 5: agg(m1, 5), 15: agg(m1, 15) }; const atr = { 5: atrSeries(bars[5]), 15: atrSeries(bars[15]) };
  const tIdx = (tf, t) => { const B = bars[tf]; let lo = 0, hi = B.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (B[mid].t < t) lo = mid + 1; else hi = mid; } return lo; };
  const tests = []; const rows = {};
  for (const sn of Object.keys(SESS).filter((k) => !process.env.ONLY || k === process.env.ONLY)) for (const tf of [5, 15]) for (const tpk of [100, 200]) tests.push({ id: `${sn}_m${tf}_t${tpk}`, sn, tf, tp: tpk * PIP });
  for (const T of tests) { rows[T.id] = { real: [], ctl: [[], [], []] }; let rs = 1234 + T.id.length * 97; const rnd = () => { rs = (rs * 16807) % 2147483647; return rs / 2147483647; };
    for (const d of days) { const wd = d.getUTCDay(); if (wd === 0 || wd === 6) continue; const S = SESS[T.sn](d.getTime()); const iS = firstIdx(S); if (iS >= m1.length || m1[iS].t - S > 10 * MIN) continue;
      const iM = firstIdx(S + 60 * MIN) - 1; if (iM <= iS || S + 60 * MIN - m1[iM].t > 10 * MIN) continue; const move = m1[iM].bc - m1[iS].bo;
      const k15 = tIdx(15, S + 60 * MIN) - 1; const a15 = atr[15][k15]; if (!a15 || Math.abs(move) < 1.5 * a15) continue; const dir = Math.sign(move);
      const B = bars[T.tf]; let k = tIdx(T.tf, S + 60 * MIN), found = null;
      for (; k < B.length && B[k].t + T.tf * MIN <= S + 240 * MIN; k++) { const c = B[k]; if (c.n < T.tf * 0.6) continue; const body = c.c - c.o, rng = c.h - c.l; if (!rng || !atr[T.tf][k]) continue;
        if (Math.sign(body) === -dir && Math.abs(body) >= 0.6 * rng && rng >= atr[T.tf][k]) { found = { c, k }; break; } }
      if (!found) continue; const ie = firstIdx(found.c.t + T.tf * MIN); if (ie >= m1.length || m1[ie].t - (found.c.t + T.tf * MIN) > 3 * MIN) continue;
      const side = dir > 0 ? 'sell' : 'buy'; const sl = side === 'buy' ? found.c.l - BUF : found.c.h + BUF; const ent = side === 'buy' ? m1[ie].ao : m1[ie].bo; const risk = Math.abs(ent - sl); if (risk > MAXRISK || risk < 0.3) continue;
      const tp = side === 'buy' ? ent + T.tp : ent - T.tp; const r = simulate(m1, ie, side, sl, tp); if (r) rows[T.id].real.push(r);
      for (let s = 0; s < 3; s++) { const sd = rnd() < 0.5 ? 'buy' : 'sell'; const en = sd === 'buy' ? m1[ie].ao : m1[ie].bo; const c = simulate(m1, ie, sd, sd === 'buy' ? en - risk : en + risk, sd === 'buy' ? en + T.tp : en - T.tp); if (c) rows[T.id].ctl[s].push(c); } } }
  const out = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), split, missingDays: miss, tests: {} };
  for (const T of tests) { const R = rows[T.id], sel = R.real.filter((x) => x.t < split), hold = R.real.filter((x) => x.t >= split); const S = stat(sel), H = stat(hold), A = stat(R.real);
    const cs = R.ctl.map((c) => stat(c.filter((x) => x.t < split)).ret); const bestCtl = Math.max(...cs);
    out.tests[T.id] = { n: A.n, ret: A.ret, pf: A.pf, t: A.t, win: A.win, avgR: A.avgR, selN: S.n, selRet: S.ret, selPf: S.pf, selT: S.t, holdN: H.n, holdRet: H.ret, holdPf: H.pf, longShare: R.real.filter((x) => x.side === 'buy').length / (A.n || 1), ctlSelRet: cs, ctlAllRet: R.ctl.map((c) => stat(c).ret),
      pass: S.n >= 30 && S.pf > 1.1 && S.t > 3.0 && H.ret > 0 && H.pf > 1 && S.ret > bestCtl }; }
  fs.writeFileSync(path.join(DATA, process.env.ONLY ? 'rrnyrev-' + process.env.ONLY + (process.env.START ? '-old' : '') + '.json' : 'rrnyrev.json'), JSON.stringify(out)); prog({ done: 'finished', miss }); console.log('FINISHED');
})().catch((e) => { console.error(e); process.exit(1); });
