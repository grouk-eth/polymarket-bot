// Backtest worker: node backtest.js <months> <costs> — downloads history (cached), runs every
// strategy on every symbol, writes data/backtest.json and progress to data/backtest-progress.json.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { SYMBOLS, day: dukaDay } = require('./lib/data');
const { Exness } = require('./lib/exness');
const { Engine, metrics } = require('./lib/engine');
const { BT, ALLX, DAILY, FIXSET } = require('./lib/strategies');

const DATA = path.join(__dirname, 'data');
const SET = ['crypto', 'exn'].includes(process.argv[4]) ? process.argv[4] : 'fx'; // crypto, FX (Dukascopy) and Exness data run as separate backtests
const RUN = SET === 'exn' ? Object.fromEntries(Object.entries(ALLX).filter(([k]) => !DAILY.includes(k))) : SET === 'fx' ? Object.fromEntries(FIXSET.map((k) => [k, ALLX[k]])) : BT; // the 5/15/30-minute research strategies are tested on the Exness data set only
const months = SET === 'exn' ? Math.max(1, Math.min(12, Number(process.argv[2]) || 12)) : Math.max(1, Math.min(60, Number(process.argv[2]) || 24)); // Exness serves M1 history for about a year
const costs = SET === 'exn' ? 'real' : process.argv[3] === 'raw' ? 'raw' : process.argv[3] === 'stress' ? 'stress' : 'standard';
const only = (s) => SET === 'exn' || (SET === 'crypto') === (SYMBOLS[s].src === 'crypto');

// Exness M1 bars (real bid and ask), cached per symbol and day like the Dukascopy ones
let ex = null; const exSym = {}; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function exnInit() {
  ex = new Exness({ apiKey: process.env.EXN_API_KEY, privateKey: process.env.EXN_PRIVATE_KEY, accountId: process.env.EXN_ACCOUNT_ID, gateway: process.env.EXN_GATEWAY });
  await ex.connect();
  const inst = await ex.req('GET', `/v1/configuration/accounts/${ex.acc}/instruments`);
  const names = (inst.instruments || inst || []).map((i) => (typeof i === 'string' ? i : i.instrument || i.name)).filter(Boolean);
  for (const s of Object.keys(SYMBOLS)) exSym[s] = names.find((n) => n === s) || names.find((n) => n.startsWith(s)) || s;
}
async function exnDay(symbol, date) {
  const file = path.join(DATA, 'cache-exn', symbol, date.toISOString().slice(0, 10) + '.json.gz');
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file))); } catch {}
  let bars, err;
  for (let a = 0; a < 3 && !bars; a++) { try { bars = await ex.candles(exSym[symbol], date, new Date(date.getTime() + 864e5)); } catch (e) { err = e; await sleep(2000 * (a + 1)); } }
  if (!bars) throw err;
  await sleep(100);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  if (date < today) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(bars))); }
  return bars;
}
const day = (s, d) => (SET === 'exn' ? exnDay(s, d) : dukaDay(s, d));
const START = 10000;
const progress = (o) => fs.writeFileSync(path.join(DATA, `backtest-progress-${SET}.json`), JSON.stringify({ ...o, t: Date.now() }));

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  if (SET === 'exn') await exnInit();
  const to = new Date(); to.setUTCHours(0, 0, 0, 0);
  const from = new Date(to); from.setUTCMonth(from.getUTCMonth() - months);
  const syms = Object.keys(SYMBOLS).filter(only); const days = [];
  for (const d = new Date(from); d < to; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
  // 1) download everything to the disk cache (resumable), 2) replay day by day to keep memory small
  const missing = new Set(); // days Dukascopy kept refusing; retried once more, then left out
  for (const [i, s] of syms.entries()) for (const [k, d] of days.entries()) {
    try { await day(s, d); } catch { missing.add(s + d.toISOString().slice(0, 10)); }
    if (k % 5 === 0 || k === days.length - 1) progress({ phase: 'download', sym: s, done: i * days.length + k + 1, total: syms.length * days.length, missing: missing.size });
  }
  if (missing.size) { progress({ phase: 'download', sym: 'retry', done: syms.length * days.length, total: syms.length * days.length, missing: missing.size });
    await new Promise((r) => setTimeout(r, 300000));
    for (const s of syms) for (const d of days) { const k = s + d.toISOString().slice(0, 10); if (missing.has(k)) { try { await day(s, d); missing.delete(k); } catch {} } }
  }
  const e = new Engine({ balance: START, costs, symbols: syms, strategies: Object.keys(RUN) });
  for (const [k, d] of days.entries()) {
    const merged = [];
    for (const s of syms) { if (missing.has(s + d.toISOString().slice(0, 10))) continue; for (const b of await day(s, d)) merged.push([b.t, s, b]); }
    merged.sort((a, b) => a[0] - b[0]);
    for (const [, s, b] of merged) e.bar(s, b);
    if (k % 20 === 0) progress({ phase: 'simulate', done: k + 1, total: days.length });
  }
  const split = from.getTime() + (to - from) * 0.6; // first 60% = in-sample, last 40% = out-of-sample
  const res = { set: SET, generatedAt: Date.now(), from: from.getTime(), to: to.getTime(), months, costs, start: START, split, missingDays: missing.size, coverage: Object.fromEntries(syms.map((x) => [x, 1 - [...missing].filter((m) => m.startsWith(x)).length / days.length])), strategies: {} };
  for (const s of Object.keys(RUN)) {
    const tr = e.trades.filter((t) => t.strategy === s);
    const bySym = {}, byYear = {};
    for (const sym of syms) bySym[sym] = metrics(tr.filter((t) => t.sym === sym), START);
    for (const y of [...new Set(tr.map((t) => new Date(t.t1).getUTCFullYear()))]) byYear[y] = metrics(tr.filter((t) => new Date(t.t1).getUTCFullYear() === y), START);
    const curve = []; let bal = START; for (const t of tr) { bal += t.pnl; curve.push([t.t1, Math.round(bal * 100) / 100]); }
    const step = Math.max(1, Math.floor(curve.length / 600));
    res.strategies[s] = {
      name: RUN[s]().name, all: metrics(tr, START),
      inSample: metrics(tr.filter((t) => t.t1 < split), START), outSample: metrics(tr.filter((t) => t.t1 >= split), START),
      bySym, byYear, curve: curve.filter((_, i) => i % step === 0 || i === curve.length - 1),
      recent: tr.slice(-30).reverse(),
      rHist: (() => { const h = new Array(29).fill(0); for (const t of tr) h[Math.max(0, Math.min(28, Math.floor((t.r + 2) * 4)))]++; return h; })(), // R from -2 to +5, 0.25 bins
      bySide: { buy: metrics(tr.filter((t) => t.side === 'buy'), START), sell: metrics(tr.filter((t) => t.side === 'sell'), START) },
      avgHoldMin: tr.length ? tr.reduce((a, t) => a + (t.t1 - t.t0), 0) / tr.length / 60000 : null,
    };
  }
  // every simulated trade, compact: [strategy, sym, side, lots, entry, exit, why, pnl, r, t0, t1]
  fs.writeFileSync(path.join(DATA, `backtest-trades-${SET}.json`), JSON.stringify(e.trades.map((t) => [t.strategy, t.sym, t.side, t.lots, t.entry, t.exit, t.why, Math.round(t.pnl * 100) / 100, Math.round(t.r * 100) / 100, t.t0, t.t1])));
  fs.writeFileSync(path.join(DATA, `backtest-${SET}.json`), JSON.stringify(res));
  progress({ phase: 'done', done: 1, total: 1 });
})().catch((err) => { progress({ phase: 'error', error: String(err.message || err) }); process.exit(1); });
