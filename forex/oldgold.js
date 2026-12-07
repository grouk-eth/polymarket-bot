// Regime check on OLDER gold data (2022-01 .. 2024-11), i.e. BEFORE the 24-month window every earlier test used. Written down BEFORE any result, no tuning.
// Why: the last two years were a strong gold uptrend; long-biased rules look good there for free. This asks whether the candidates survive other regimes (2022-2024).
// Candidates (exact rules from the earlier tests, unchanged): paper trend/trend15/trend30, and from batch 2: ov_long, rsi2_long, squeeze, pdbrk, inside, plus the g2 random controls.
// Reading: a candidate "holds" only if PF > 1.1 and t > 2 over the whole period, positive in at least 5 of 3 calendar years, and it beats the g2 controls. Raw costs only.
// Writes data/rrold-xau.json. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
(async () => {
  const S = require('./lib/strategies'); const { day } = require('./lib/data'); const { Engine, metrics } = require('./lib/engine'); const F = require('./famxau');
  const DATA = path.join(__dirname, 'data'); const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrold-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));
  const KEEP = new Set(['ov_long', 'ov_short', 'rsi2_long', 'rsi2_short', 'squeeze', 'pdbrk', 'pdfade', 'inside', 'pull4h', 'g2_1', 'g2_2', 'g2_3', 'g1_1', 'g1_2', 'g1_3']);
  const T = F.TESTS.filter((t) => KEEP.has(t.id)); for (const t of T) S.ALLX[t.id] = t.make;
  const names = ['trend', 'trend15', 'trend30', ...T.map((t) => t.id)];
  let missing = 0; const e = new Engine({ balance: 10000, costs: 'raw', symbols: ['XAUUSD'], strategies: names });
  const from = new Date(Date.UTC(2022, 0, 1)), to = new Date(Date.UTC(2024, 11, 1));
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  fs.mkdirSync(DATA, { recursive: true });
  for (const [i, d] of days.entries()) { let ok = false; for (let k = 0; k < 6 && !ok; k++) { try { const had = require('fs').existsSync(require('path').join(__dirname, 'data', 'cache', 'XAUUSD', d.toISOString().slice(0, 10) + '.json.gz')); for (const b of await day('XAUUSD', d)) e.bar('XAUUSD', b); ok = true; if (!had) await new Promise((r) => setTimeout(r, 2000)); } catch { await new Promise((r) => setTimeout(r, 60000)); } } if (!ok) missing++; if (i % 5 === 0) progress({ done: i + 1, total: days.length }); }
  const out = {};
  for (const id of names) {
    const tr = e.trades.filter((x) => x.strategy === id); const A = metrics(tr, 1e4); const byYear = {};
    for (let y = 2022; y <= 2024; y++) { const m = metrics(tr.filter((x) => new Date(x.t1).getUTCFullYear() === y), 1e4); byYear[y] = { n: m.trades, ret: m.retPct }; }
    out[id] = { n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct, longRet: tr.filter((x) => x.side === 'buy').reduce((a, x) => a + x.pnl, 0) / 100, shortRet: tr.filter((x) => x.side === 'sell').reduce((a, x) => a + x.pnl, 0) / 100, byYear };
  }
  fs.writeFileSync(path.join(DATA, 'rrold-xau.json'), JSON.stringify({ generatedAt: Date.now(), from: +from, to: +to, missingDays: missing, totalDays: days.length, valid: missing <= days.length * 0.03, runs: out })); progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
