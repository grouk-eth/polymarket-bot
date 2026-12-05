// Free 1-minute price feed used for paper trading when no Exness key is available.
// Yahoo gives one mid price per minute (no bid/ask), so a small assumed spread is added.
// Gold is the COMEX futures contract (GC=F), not spot XAUUSD: it trades a little above spot.
'use strict';
const MAP = { EURUSD: 'EURUSD=X', GBPUSD: 'GBPUSD=X', USDJPY: 'JPY=X', XAUUSD: 'GC=F', BTCUSD: 'BTC-USD', ETHUSD: 'ETH-USD' };
const SPREAD = { EURUSD: 0.00002, GBPUSD: 0.00003, USDJPY: 0.003, XAUUSD: 0.05, BTCUSD: 0, ETHUSD: 0 };

async function candles(sym, from, to) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(MAP[sym])}?interval=1m&period1=${Math.floor(from / 1000)}&period2=${Math.ceil(to / 1000) + 60}`;
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (fx-desk)' }, signal: AbortSignal.timeout(20000) });
      if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 3000 * (i + 1))); lastErr = new Error('Yahoo rate limited'); continue; }
      if (!r.ok) throw new Error('Yahoo ' + r.status);
      const j = await r.json(); const res = j.chart && j.chart.result && j.chart.result[0];
      if (!res || !res.timestamp) return [];
      const q = res.indicators.quote[0]; const h = SPREAD[sym] / 2; const out = [];
      res.timestamp.forEach((ts, k) => {
        const o = q.open[k], hi = q.high[k], lo = q.low[k], c = q.close[k];
        if (o == null || hi == null || lo == null || c == null) return;
        if (ts * 1000 < from || ts * 1000 >= to) return; // Yahoo can return more than the asked range
        out.push({ t: ts * 1000, bo: o - h, bh: hi - h, bl: lo - h, bc: c - h, ao: o + h, ah: hi + h, al: lo + h, ac: c + h });
      });
      return out;
    } catch (e) { lastErr = e; await new Promise((ok) => setTimeout(ok, 1500)); }
  }
  throw lastErr;
}
// Latest traded price (a few seconds old at most while the market is open).
async function quote(sym) {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(MAP[sym])}?interval=1d&range=1d`, { headers: { 'user-agent': 'Mozilla/5.0 (fx-desk)' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Yahoo ' + r.status);
  const m = (await r.json()).chart.result[0].meta; if (!m || m.regularMarketPrice == null) return null;
  return { px: m.regularMarketPrice, t: (m.regularMarketTime || 0) * 1000 };
}
// Daily bars for seeding the slow trend strategies (they need 60-120 days of history; Exness serves M1 only).
async function daily(sym, days) {
  const to = Math.floor(Date.now() / 1000), from = to - days * 86400;
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(MAP[sym])}?interval=1d&period1=${from}&period2=${to}`, { headers: { 'user-agent': 'Mozilla/5.0 (fx-desk)' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('Yahoo ' + r.status);
  const res = ((await r.json()).chart.result || [])[0]; if (!res || !res.timestamp) return [];
  const q = res.indicators.quote[0];
  return res.timestamp.map((ts, k) => ({ t: ts * 1000 - ((ts * 1000) % 864e5), o: q.open[k], h: q.high[k], l: q.low[k], c: q.close[k] })).filter((b) => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
}
module.exports = { candles, quote, daily, MAP };
