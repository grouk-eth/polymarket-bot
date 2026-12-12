// Batch 14, written down BEFORE any result, no tuning afterwards. Owner wants more trades ("scalping"). Nothing here touches paper trading.
// New fact since batch 12: the Exness quotes show a much smaller BTC/ETH spread (0.002% / 0.009% in 36 samples) than the 0.10% round trip assumed so far. Those samples were suspiciously constant,
// and the commission on crypto is not confirmed, so the true cost is NOT known yet. This batch therefore asks: at which cost does the faster trend rule survive?
// Rule: exactly the batch-12/13 rule and code (lib/dc10.js step): Donchian 20/10 + ADX(14) > 22 + EMA200, stop 2 x ATR, exit on the opposite 10-bar band. Markets: BTC and ETH only (what Exness offers).
// Two tests: S15 = 15-minute bars, S60 = 1-hour bars; BTC+ETH together, 1R risk per trade, Binance spot data 2020-01 to now.
// VERDICT cost, fixed now: 0.04% of notional per round trip (about $19 on one BTC: spread + commission, a guess on the careful side of the measured quote). Also shown at 0.01% and 0.10% as sensitivity only.
// PASS at the verdict cost needs ALL of: t of the portfolio's daily R > 2.8, mean daily R > 0 in both halves, both coins positive, at least 250 trades a year. Writes data/rrb14.json.
'use strict';
const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const { indicators, step } = require('./lib/dc10'); const DATA = path.join(__dirname, 'data'); const DAY = 864e5, M15 = 15 * 60e3;
const mean = (x) => x.reduce((a, v) => a + v, 0) / (x.length || 1);
function agg(bars, ms) { const out = []; let cur = null; for (const b of bars) { const k = Math.floor(b.t / ms) * ms; if (!cur || cur.t !== k) { cur = { t: k, o: b.o, h: b.h, l: b.l, c: b.c }; out.push(cur); } else { if (b.h > cur.h) cur.h = b.h; if (b.l < cur.l) cur.l = b.l; cur.c = b.c; } } return out; }
function trades(B) { const I = indicators(B); const T = []; let pos = null; for (let i = 0; i < B.length; i++) { const r = step(B, I, i, pos); if (r.closed) { const p = r.closed.pos; T.push({ t: B[i].t, g: (r.closed.exit - p.e) * p.d, e: p.e, risk: p.risk, hold: B[i].t - p.bar }); } pos = r.pos; } return T; }
function port(per, cost) { const all = []; for (const c of Object.keys(per)) for (const t of per[c]) all.push({ c, t: t.t, r: (t.g - cost * t.e) / t.risk, costR: cost * t.e / t.risk, hold: t.hold }); all.sort((a, b) => a.t - b.t);
  const d0 = Math.floor(all[0].t / DAY), d1 = Math.floor(all[all.length - 1].t / DAY); const days = new Array(d1 - d0 + 1).fill(0); for (const t of all) days[Math.floor(t.t / DAY) - d0] += t.r;
  const m = mean(days), sd = Math.sqrt(days.reduce((a, v) => a + (v - m) ** 2, 0) / (days.length - 1)), h = days.length >> 1; let eq = 0, pk = 0, dd = 0; for (const v of days) { eq += v; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); }
  const by = {}; for (const t of all) { const y = new Date(t.t).getUTCFullYear(); by[y] = +((by[y] || 0) + t.r).toFixed(1); } const coins = {}; for (const c of Object.keys(per)) coins[c] = mean(all.filter((t) => t.c === c).map((t) => t.r));
  const yrs = days.length / 365; const res = { n: all.length, tradesPerYear: all.length / yrs, tradesPerDay: all.length / days.length, winPct: 100 * all.filter((t) => t.r > 0).length / all.length, meanR: mean(all.map((t) => t.r)), avgCostR: mean(all.map((t) => t.costR)), totalR: eq, tDaily: m / (sd / Math.sqrt(days.length)), h1: mean(days.slice(0, h)), h2: mean(days.slice(h)), maxDrawdownR: dd, avgHoldHours: mean(all.map((t) => t.hold)) / 36e5, coins, byYear: by };
  res.pass = res.tDaily > 2.8 && res.h1 > 0 && res.h2 > 0 && Object.values(coins).every((x) => x > 0) && res.tradesPerYear >= 250; return res; }
const res = { generatedAt: Date.now(), verdictCost: 0.0004, tests: {}, sensitivity: {} }; const p15 = {}, p60 = {};
for (const c of ['BTC', 'ETH']) { const m15 = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(DATA, 'cache', `b12-${c}USDT-15m.json.gz`)))); m15.pop(); p15[c] = trades(m15); p60[c] = trades(agg(m15, 4 * M15)); }
const f = (x, d = 2) => x.toFixed(d);
for (const [k, per] of [['S15_BTC_ETH_15m', p15], ['S60_BTC_ETH_1h', p60]]) { res.tests[k] = port(per, 0.0004); res.sensitivity[k] = { c001: port(per, 0.0001), c010: port(per, 0.001), c000: port(per, 0) };
  for (const [lab, v] of [['VERDICT 0.04%', res.tests[k]], ['  cost 0.00%', res.sensitivity[k].c000], ['  cost 0.01%', res.sensitivity[k].c001], ['  cost 0.10%', res.sensitivity[k].c010]])
    console.log(`${lab.startsWith('V') ? (v.pass ? 'PASS ' : 'FAIL ') + k + ' ' : ''}${lab}: n=${v.n} perDay=${f(v.tradesPerDay)} win=${f(v.winPct, 1)}% meanR=${f(v.meanR, 3)} costR=${f(v.avgCostR, 3)} totalR=${f(v.totalR, 0)} tDaily=${f(v.tDaily)} h1=${f(v.h1, 3)} h2=${f(v.h2, 3)} maxDD=${f(v.maxDrawdownR, 0)}R hold=${f(v.avgHoldHours, 1)}h BTC=${f(v.coins.BTC, 3)} ETH=${f(v.coins.ETH, 3)}`);
  console.log('  years @0.04%: ' + Object.entries(res.tests[k].byYear).map(([y, r]) => y + ' ' + r + 'R').join(' | ')); }
fs.writeFileSync(path.join(DATA, 'rrb14.json'), JSON.stringify(res, null, 1));
