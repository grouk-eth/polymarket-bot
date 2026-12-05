// Historical 1-minute bid/ask candles from Dukascopy's public datafeed, cached on disk.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { decompressLzma } = require('./lzma');

const SYMBOLS = {
  EURUSD: { src: 'duka', scale: 1e5, pip: 0.0001, contract: 100000, ask: 0.00002 },
  GBPUSD: { src: 'duka', scale: 1e5, pip: 0.0001, contract: 100000, ask: 0.00003 },
  USDJPY: { src: 'duka', scale: 1e3, pip: 0.01, contract: 100000, ask: 0.003 },
  XAUUSD: { src: 'duka', scale: 1e3, pip: 0.1, contract: 100, ask: 0.05 },
  BTCUSD: { src: 'crypto', bn: 'BTCUSDT', cb: 'BTC-USD', scale: 1e2, pip: 1, contract: 1 },
  ETHUSD: { src: 'crypto', bn: 'ETHUSDT', cb: 'ETH-USD', scale: 1e2, pip: 0.1, contract: 1 },
};
const CACHE = path.join(__dirname, '..', 'data', 'cache');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let queue = Promise.resolve();
const slot = (ms) => { const p = queue.then(() => sleep(ms)); queue = p; return p; }; // process-wide pacing

// Dukascopy throttles hard: one request every 3s, long backoff, give up on a day after 8 tries.
async function fetchFile(url) {
  for (let attempt = 0; attempt < 8; attempt++) {
    await slot(3000);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'user-agent': 'fx-backtest/1.0' } });
      if (r.status === 404) return null;
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      await sleep(Math.min(96000, 3000 * 2 ** Math.min(attempt, 5)));
    } catch { await sleep(Math.min(96000, 3000 * 2 ** Math.min(attempt, 5))); }
  }
  throw new Error('download failed ' + url);
}

// Crypto: Binance public klines (no key), Coinbase as fallback. No bid/ask in the data: bid = ask = price.
async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'fx-backtest/1.0' } });
  if (!r.ok) throw new Error(url.split('?')[0] + ' ' + r.status);
  return r.json();
}
async function cryptoRange(symbol, t0, t1) {
  const cfg = SYMBOLS[symbol]; const out = [];
  try {
    for (let from = t0; from < t1; from += 1000 * 60000) {
      const k = await getJson(`https://data-api.binance.vision/api/v3/klines?symbol=${cfg.bn}&interval=1m&startTime=${from}&endTime=${Math.min(from + 1000 * 60000, t1) - 1}&limit=1000`);
      for (const x of k) out.push({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] });
      await sleep(250);
    }
  } catch (e1) {
    out.length = 0;
    for (let from = t0; from < t1; from += 300 * 60000) {
      const end = Math.min(from + 300 * 60000, t1);
      const k = await getJson(`https://api.exchange.coinbase.com/products/${cfg.cb}/candles?granularity=60&start=${new Date(from).toISOString()}&end=${new Date(end - 60000).toISOString()}`);
      for (const x of k.sort((a, b) => a[0] - b[0])) out.push({ t: x[0] * 1000, l: x[1], h: x[2], o: x[3], c: x[4], v: x[5] });
      await sleep(350);
    }
  }
  return out.filter((b) => b.v > 0).map((b) => ({ t: b.t, bo: b.o, bh: b.h, bl: b.l, bc: b.c, ao: b.o, ah: b.h, al: b.l, ac: b.c }));
}
const cryptoDay = (symbol, t0) => cryptoRange(symbol, t0, t0 + 864e5);

function parse(buf, scale, dayStart) {
  if (!buf || !buf.length) return [];
  const raw = decompressLzma(buf); const out = [];
  for (let i = 0; i + 24 <= raw.length; i += 24) {
    out.push({
      t: dayStart + raw.readInt32BE(i) * 1000,
      o: raw.readInt32BE(i + 4) / scale, c: raw.readInt32BE(i + 8) / scale,
      l: raw.readInt32BE(i + 12) / scale, h: raw.readInt32BE(i + 16) / scale,
      v: raw.readFloatBE(i + 20),
    });
  }
  return out;
}

// One UTC day of M1 bars: [{t, bo,bh,bl,bc, ao,ah,al,ac}] (only minutes that traded)
async function day(symbol, date, opts = {}) {
  const key = date.toISOString().slice(0, 10);
  const file = path.join(CACHE, symbol, key + '.json.gz');
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file))); } catch {}
  if (opts.cacheOnly) return [];
  const wd = date.getUTCDay(); const cfg = SYMBOLS[symbol];
  let bars = [];
  if (cfg.src === 'crypto') bars = await cryptoDay(symbol, date.getTime());
  else if (wd !== 6) { // Saturday has no FX data
    const base = `https://datafeed.dukascopy.com/datafeed/${symbol}/${date.getUTCFullYear()}/${String(date.getUTCMonth()).padStart(2, '0')}/${String(date.getUTCDate()).padStart(2, '0')}`;
    const bid = parse(await fetchFile(base + '/BID_candles_min_1.bi5'), cfg.scale, date.getTime());
    for (const b of bid) { // only the bid side is downloaded (half the requests); ask = bid + a typical raw spread
      if (b.v === 0) continue; // flat filler minutes
      bars.push({ t: b.t, bo: b.o, bh: b.h, bl: b.l, bc: b.c, ao: b.o + cfg.ask, ah: b.h + cfg.ask, al: b.l + cfg.ask, ac: b.c + cfg.ask });
    }
  }
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  if (date < today) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(bars))); }
  return bars;
}

async function range(symbol, from, to, onProgress) {
  const out = []; const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const total = Math.ceil((to - d) / 864e5); let i = 0;
  for (; d < to; d.setUTCDate(d.getUTCDate() + 1)) {
    const bars = await day(symbol, new Date(d));
    for (const b of bars) out.push(b);
    if (onProgress) onProgress(symbol, ++i, total);
  }
  return out;
}

module.exports = { SYMBOLS, day, range, cryptoRange };
