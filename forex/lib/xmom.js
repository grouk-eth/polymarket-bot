// Paper account for the cross-coin momentum L/S test (research batch 8, LS_14): every 7 days rank 10 coins by their 14-day return, long the top 3, short the bottom 3,
// scaled to 10% annual vol (trailing 60 days), cost 0.15% per unit of turnover, marked to market on each UTC daily close. TEST ONLY: paper, no orders anywhere.
// Not included (same as the backtest): funding/borrow on the shorts; only coins that still trade today are in the universe.
'use strict';
const DAY = 864e5, COINS = ['BTC', 'ETH', 'BNB', 'XRP', 'ADA', 'DOGE', 'LTC', 'LINK', 'TRX', 'SOL'], LB = 14, COST = 0.0015, KEY = 'xmomls14';
const dnum = (t) => Math.floor(t / DAY);
async function closes(fetchFn, days) { // coin -> Map(dayStart -> close), complete UTC days only
  const today = Math.floor(Date.now() / DAY) * DAY, M = {};
  for (const c of COINS) { const r = await fetchFn(`https://data-api.binance.vision/api/v3/klines?symbol=${c}USDT&interval=1d&startTime=${today - days * DAY}&limit=1000`, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(c + ' binance ' + r.status); const k = await r.json(); M[c] = new Map(k.filter((x) => x[0] < today).map((x) => [x[0], +x[4]])); }
  return M;
}
function weights(M, d) { // ranking at the close of day d
  const el = COINS.filter((c) => M[c].has(d) && M[c].has(d - LB * DAY)); if (el.length < 6) return {};
  const order = el.slice().sort((a, b) => M[b].get(d) / M[b].get(d - LB * DAY) - M[a].get(d) / M[a].get(d - LB * DAY)); const w = {};
  for (const c of order.slice(0, 3)) w[c] = 1 / 3; for (const c of order.slice(-3)) w[c] = -1 / 3; return w;
}
const gross = (M, w, d) => { let g = 0; for (const [c, x] of Object.entries(w)) if (M[c].has(d) && M[c].has(d - DAY)) g += x * (M[c].get(d) / M[c].get(d - DAY) - 1); return g; };
const scale = (raw) => { const r = raw.slice(-60); if (r.length < 30) return 0; const m = r.reduce((a, b) => a + b, 0) / r.length; const sd = Math.sqrt(Math.max(r.reduce((a, b) => a + b * b, 0) / r.length - m * m, 0)) * Math.sqrt(365); return sd > 0 ? Math.min(2, 0.10 / sd) : 0; };
function createBasket({ S, save, log, fetchFn = fetch }) {
  let busy = false;
  async function tick() {
    if (busy) return; busy = true;
    try {
      const today = Math.floor(Date.now() / DAY) * DAY; const start = S.config.paperBalance;
      if (!S.xmom) { // start: seed the vol history from the last 100 days (no trades, no equity), then hold the current ranking from the last complete close
        const M = await closes(fetchFn, 130); const last = today - DAY; let w = {}; const raw = [];
        for (let d = last - 100 * DAY; d <= last; d += DAY) { if (dnum(d) % 7 === 0 && d > last - 100 * DAY) w = weights(M, d - DAY); if (Object.keys(w).length) raw.push(gross(M, w, d)); }
        const w0 = weights(M, last); if (!Object.keys(w0).length) throw new Error('not enough coins to rank');
        S.xmom = { startedAt: Date.now(), lastDay: last, equity: start, holdEquity: start, holdFrom: Date.now(), w: w0, raw: raw.slice(-90), nRebal: 0 };
        log('paper', `Cross-coin momentum L/S 14d (TEST) started: long ${Object.entries(w0).filter(([, x]) => x > 0).map(([c]) => c).join('/')}, short ${Object.entries(w0).filter(([, x]) => x < 0).map(([c]) => c).join('/')}`); save(); return;
      }
      const X = S.xmom; if (X.lastDay + DAY >= today) return; // nothing complete and new
      const M = await closes(fetchFn, Math.min(300, Math.ceil((today - X.lastDay) / DAY) + LB + 5));
      for (let d = X.lastDay + DAY; d < today; d += DAY) {
        const s0 = scale(X.raw), g = gross(M, X.w, d); X.raw.push(g); X.raw = X.raw.slice(-120); X.equity *= 1 + s0 * g; X.lastDay = d;
        if (dnum(d + DAY) % 7 === 0) { const nw = weights(M, d); if (Object.keys(nw).length) { let turn = 0; for (const c of new Set([...Object.keys(X.w), ...Object.keys(nw)])) turn += Math.abs((nw[c] || 0) - (X.w[c] || 0)); X.equity *= 1 - scale(X.raw) * COST * turn;
          const pnl = X.equity - X.holdEquity; const tr = { strategy: KEY, sym: 'BASKET', side: 'buy', lots: 1, entry: X.holdEquity, exit: X.equity, pnl, r: pnl / (X.holdEquity * 0.01), t0: X.holdFrom, t1: d + DAY, why: 'rebal', note: 'Basket rebalance: ' + Object.entries(X.w).map(([c, x]) => (x > 0 ? '+' : '-') + c).join(' ') + ' closed, now ' + Object.entries(nw).map(([c, x]) => (x > 0 ? '+' : '-') + c).join(' ') };
          S.paperTrades.unshift(tr); if (S.paperTrades.length > 2000) S.paperTrades.length = 2000; X.nRebal++; X.holdEquity = X.equity; X.holdFrom = d + DAY; X.w = nw;
          log('paper', `${KEY} BASKET REBAL ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)} → long ${Object.entries(nw).filter(([, x]) => x > 0).map(([c]) => c).join('/')}, short ${Object.entries(nw).filter(([, x]) => x < 0).map(([c]) => c).join('/')}`); } } }
      save();
    } catch (e) { log('error', 'xmom: ' + e.message); } finally { busy = false; }
  }
  const status = () => (S.xmom ? { equity: S.xmom.equity, holdEquity: S.xmom.holdEquity, w: S.xmom.w, lastDay: S.xmom.lastDay, startedAt: S.xmom.startedAt, nRebal: S.xmom.nRebal, nextRebal: (() => { let d = S.xmom.lastDay + 2 * DAY; while (dnum(d) % 7 !== 0) d += DAY; return d; })() } : null);
  return { tick, status, KEY, NAME: 'CROSS-COIN L/S 14D (TEST)' };
}
module.exports = { createBasket, KEY, weights, gross, scale, COINS };
