// Research: replace every strategy's exits with a FIXED pip stop and target (1:1 and 1:2), keep its entries,
// and test on the Dukascopy FX + gold set (24 months, same cache as the FX backtest). Writes data/rrgrid-fx.json.
// Costs: 'zero' = no extra cost (feed's built-in bid/ask only; shows whether the entries have any edge at all),
// 'raw' = Exness Raw Spread commission $3.50/lot/side. Nothing here touches paper trading.
'use strict';
const fs = require('fs');
const path = require('path');
const S = require('./lib/strategies');
const { SYMBOLS, day } = require('./lib/data');
const { Engine, metrics, COSTS } = require('./lib/engine');

COSTS.zero = Object.fromEntries(Object.keys(COSTS.standard).map((k) => [k, { spread: 0, comm: 0 }]));
const DATA = path.join(__dirname, 'data');
const SYMS = ['XAUUSD'];
const PIPS = { XAUUSD: [30, 50, 100, 200, 400] }; // stop distance in pips (1 pip = $0.10, so $3 ... $40); target = 1x or 2x the stop
const RRS = [1, 2];
const BASE = Object.keys(S.ALLX).filter((k) => !S.DAILY.includes(k));
const progress = (o) => fs.writeFileSync(path.join(DATA, 'rrgrid-xau-progress.json'), JSON.stringify({ ...o, t: Date.now() }));

function variants() {
  const names = [];
  for (const k of BASE) for (const i of [0, 1, 2, 3, 4]) for (const rr of RRS) {
    const id = `${k}@${i}x${rr}`; names.push(id);
    S.ALLX[id] = (sym) => {
      const o = S.ALLX[k](sym); const f = o.onBar.bind(o);
      const d = (PIPS[sym] || PIPS.XAUUSD)[i] * (sym ? SYMBOLS[sym].pip : 0); // Engine also calls this without a symbol just to read the timeframe
      return { ...o, id, onBar(b) {
        const s = f(b); if (!s) return null; const buy = s.side === 'buy';
        const { maxBars, ...rest } = s; // the original time exit goes too: exits are fully replaced
        return { ...rest, sl: buy ? b.c - d : b.c + d, tp: buy ? b.c + rr * d : b.c - rr * d };
      } };
    };
  }
  return names;
}

async function run(costs, names, days, start, split) {
  const e = new Engine({ balance: 10000, costs, symbols: SYMS, strategies: names });
  for (const [k, d] of days.entries()) {
    const m = [];
    for (const s of SYMS) { try { for (const b of await day(s, d)) m.push([b.t, s, b]); } catch {} }
    m.sort((a, b) => a[0] - b[0]);
    for (const [, s, b] of m) e.bar(s, b);
    if (k % 20 === 0) progress({ phase: costs, done: k + 1, total: days.length });
  }
  const out = {};
  for (const id of names) {
    const tr = e.trades.filter((t) => t.strategy === id); const sl = (x) => x.map((t) => t.t1);
    const A = metrics(tr, 1e4), I = metrics(tr.filter((t) => t.t1 < split), 1e4), O = metrics(tr.filter((t) => t.t1 >= split), 1e4);
    const side = (x) => tr.filter((t) => t.side === x).reduce((a, t) => a + t.pnl, 0) / 1e4 * 100; const nSide = (x) => tr.filter((t) => t.side === x).length;
    const bySym = {}; for (const s of SYMS) { const m = metrics(tr.filter((t) => t.sym === s), 1e4); bySym[s] = { n: m.trades, ret: m.retPct, pf: m.pf, t: m.tStat }; }
    out[id] = { n: A.trades, ret: A.retPct, pf: A.pf, t: A.tStat, win: A.winRate, dd: A.maxDDPct, isRet: I.retPct, osRet: O.retPct, bySym, longRet: side('buy'), shortRet: side('sell'), nLong: nSide('buy'), nShort: nSide('sell'),
      pass: A.trades >= 30 && A.pf > 1.1 && A.tStat > 2 && I.retPct > 0 && O.retPct > 0 };
  }
  return out;
}

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const to = new Date(); to.setUTCHours(0, 0, 0, 0); const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - 24);
  const days = []; for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  const split = from.getTime() + (to - from) * 0.6; const names = variants();
  const res = { generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), pips: PIPS, rrs: RRS, runs: {} };
  { const f = await day('XAUUSD', days[0]); const l = await day('XAUUSD', days[days.length - 1]); res.buyHold = f.length && l.length ? (l[l.length - 1].bc / f[0].bo - 1) * 100 : null; }
  for (const c of ['zero', 'raw']) res.runs[c] = await run(c, names, days, 1e4, split);
  fs.writeFileSync(path.join(DATA, 'rrgrid-xau.json'), JSON.stringify(res));
  progress({ phase: 'done' });
})().catch((e) => { console.error(e); process.exit(1); });
