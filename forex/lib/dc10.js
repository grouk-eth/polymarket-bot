// Paper-only TEST account "dc10": Donchian 20/10 + ADX(14) > 22 + EMA200 trend on 4-hour bars, 10 coins (research batch 13, b13.js: 2372 trades 2020-2026, about 1 per day,
// mean +0.24R after costs, t 3.13 on daily results, 9 of 10 coins positive, worst drawdown 71R). Virtual account: Binance 4h bars, not the 1-minute Exness engine (the desk only has BTC/ETH there).
// Rule per coin (same as the backtest): on a closed 4h bar, close above the previous 20-bar high, above EMA200 and ADX > 22 -> long (short mirrored). Stop 2 x ATR(14). Exit on a close beyond
// the opposite 10-bar band. Fills at the close of the signal bar (= next open in a 24/7 market); a stop inside a bar fills at the stop (or the bar's open if it gapped past it).
// Risk per trade 0.25% of the account, because the backtest drawdown was 71R (0.25% x 71 = about 18%). Cost 0.10% round trip for BTC/ETH, 0.20% for the others. Funding/swap NOT included.
// It never joins a trade that was already running when the account started: every coin waits for its next fresh signal.
'use strict';
const H4 = 4 * 36e5, KEY = 'dc10', COINS = ['BTC', 'ETH', 'BNB', 'XRP', 'ADA', 'DOGE', 'LTC', 'LINK', 'TRX', 'SOL'], RISK = 0.0025;
const costOf = (c) => (c === 'BTC' || c === 'ETH' ? 0.001 : 0.002);
function indicators(B, n = 14) { const K = 2 / 201; const ema = [], atr = [], adx = []; let e = null, a = 0, pd = 0, md = 0, ax = 0, dxs = 0, cnt = 0;
  for (let i = 0; i < B.length; i++) { const b = B[i]; e = i ? b.c * K + e * (1 - K) : b.c; ema.push(i >= 200 ? e : null); if (!i) { atr.push(null); adx.push(null); continue; } const p = B[i - 1];
    const tr = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)), up = b.h - p.h, dn = p.l - b.l, pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
    if (i <= n) { a += tr; pd += pdm; md += mdm; if (i < n) { atr.push(null); adx.push(null); continue; } } else { a = a - a / n + tr; pd = pd - pd / n + pdm; md = md - md / n + mdm; }
    atr.push(a / n); const pdi = a ? 100 * pd / a : 0, mdi = a ? 100 * md / a : 0, dx = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
    if (cnt < n) { dxs += dx; cnt++; ax = dxs / cnt; adx.push(cnt === n ? ax : null); } else { ax = (ax * (n - 1) + dx) / n; adx.push(ax); } }
  return { ema, atr, adx }; }
// One closed bar for one coin. pos = the coin's open position or null. Returns { pos, closed } (closed = { exit, why } when the position ended on this bar).
function step(B, I, i, pos) { const b = B[i]; let closed = null; const hh = (n) => { let m = -Infinity; for (let k = i - n; k < i; k++) if (B[k].h > m) m = B[k].h; return m; }, ll = (n) => { let m = Infinity; for (let k = i - n; k < i; k++) if (B[k].l < m) m = B[k].l; return m; };
  if (pos && b.t > pos.bar) { if (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl) closed = { exit: pos.d > 0 ? Math.min(pos.sl, b.o) : Math.max(pos.sl, b.o), why: 'sl' }; else if (pos.d > 0 ? b.c < ll(10) : b.c > hh(10)) closed = { exit: b.c, why: 'band' }; if (closed) { closed.pos = pos; pos = null; } }
  if (!pos && !(closed && closed.why === 'band') && i >= 220 && I.adx[i] != null && I.ema[i] != null && I.adx[i] > 22 && I.atr[i] > 0) { const d = b.c > hh(20) && b.c > I.ema[i] ? 1 : b.c < ll(20) && b.c < I.ema[i] ? -1 : 0; if (d) pos = { d, e: b.c, risk: 2 * I.atr[i], sl: b.c - d * 2 * I.atr[i], bar: b.t, t0: b.t + H4 }; }
  return { pos, closed }; }
function createDc10({ S, save, log, fetchFn = fetch, now = () => Date.now() }) {
  let busy = false; const px = {};
  const bars = async (c, limit) => { const r = await fetchFn(`https://data-api.binance.vision/api/v3/klines?symbol=${c}USDT&interval=4h&limit=${limit}`, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(c + ' binance ' + r.status); return (await r.json()).map((k) => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4] })); };
  async function tick() { if (busy) return; busy = true;
    try { const cur = Math.floor(now() / H4) * H4; // start of the bar that is still forming
      if (!S.dc10) { S.dc10 = { startedAt: now(), equity: S.config.paperBalance, last: cur - H4, pos: {}, n: 0 }; log('paper', '10-coin 4h trend (TEST) started: every coin waits for its next fresh signal'); save(); }
      const X = S.dc10; const due = X.last < cur - H4;
      for (const c of COINS) { if (!due && !X.pos[c]) continue; const all = await bars(c, due ? 1000 : 2); if (all.length) px[c] = all[all.length - 1].c; if (!due) continue;
        const B = all.filter((b) => b.t < cur); const I = indicators(B);
        for (let i = 0; i < B.length; i++) { if (B[i].t <= X.last) continue; const had = X.pos[c] || null; const r = step(B, I, i, had);
          if (r.closed) { const p = r.closed.pos; const g = (r.closed.exit - p.e) * p.d; const R = (g - costOf(c) * p.e) / p.risk; const pnl = R * p.usd; X.equity += pnl; X.n++;
            S.paperTrades.unshift({ strategy: KEY, sym: c + 'USD', side: p.d > 0 ? 'buy' : 'sell', lots: +(p.usd / p.risk).toFixed(4), entry: p.e, exit: r.closed.exit, sl: p.sl, tp: p.e + p.d * 10 * p.risk, pnl, r: R, t0: p.t0, t1: B[i].t + H4, why: r.closed.why === 'sl' ? 'sl' : 'time', bal: X.equity }); if (S.paperTrades.length > 2000) S.paperTrades.length = 2000;
            log('paper', `${KEY} ${c} ${p.d > 0 ? 'BUY' : 'SELL'} closed (${r.closed.why === 'sl' ? 'stop' : 'exit band'}) ${R >= 0 ? '+' : ''}${R.toFixed(2)}R ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`); }
          if (r.pos && r.pos !== had) { r.pos.usd = X.equity * RISK; log('signal', `${KEY} ${c} ${r.pos.d > 0 ? 'BUY' : 'SELL'} @ ${r.pos.e} stop ${r.pos.sl.toPrecision(6)} (risk $${r.pos.usd.toFixed(2)})`); }
          if (r.pos) X.pos[c] = r.pos; else delete X.pos[c]; } }
      if (due) { X.last = cur - H4; save(); }
    } catch (e) { log('error', 'dc10: ' + e.message); } finally { busy = false; } }
  const status = () => { const X = S.dc10; if (!X) return null; const open = Object.entries(X.pos).map(([c, p]) => { const q = px[c]; const R = q ? (q - p.e) * p.d / p.risk : null; return { coin: c, side: p.d > 0 ? 'buy' : 'sell', entry: p.e, sl: p.sl, t0: p.t0, riskUsd: p.usd, px: q || null, r: R, upnl: R == null ? null : R * p.usd }; });
    return { equity: X.equity, startedAt: X.startedAt, lastBar: X.last, nextBar: X.last + 2 * H4, closed: X.n, open, riskPct: RISK * 100, coins: COINS }; };
  return { tick, status, KEY, NAME: '10-COIN 4H TREND (TEST)' };
}
module.exports = { createDc10, KEY, COINS, indicators, step };
