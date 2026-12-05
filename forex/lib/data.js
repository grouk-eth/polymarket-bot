// Historical 1-minute bid/ask candles from Dukascopy's public datafeed, cached on disk.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { decompressLzma } = require('./lzma');

const SYMBOLS = {
  EURUSD: { scale: 1e5, pip: 0.0001, contract: 100000 },
  GBPUSD: { scale: 1e5, pip: 0.0001, contract: 100000 },
  USDJPY: { scale: 1e3, pip: 0.01, contract: 100000 },
  XAUUSD: { scale: 1e3, pip: 0.1, contract: 100 },
};
const CACHE = path.join(__dirname, '..', 'data', 'cache');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let queue = Promise.resolve();
const slot = () => { const p = queue.then(() => sleep(1500)); queue = p; return p; }; // one request every 1.5s, process-wide

async function fetchFile(url) {
  for (let attempt = 0; attempt < 30; attempt++) {
    await slot();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(30000), headers: { 'user-agent': 'fx-backtest/1.0' } });
      if (r.status === 404) return null;
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      await sleep(Math.min(120000, 3000 * 2 ** Math.min(attempt, 6)));
    } catch { await sleep(Math.min(120000, 3000 * 2 ** Math.min(attempt, 6))); }
  }
  throw new Error('download failed ' + url);
}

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
async function day(symbol, date) {
  const key = date.toISOString().slice(0, 10);
  const file = path.join(CACHE, symbol, key + '.json.gz');
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file))); } catch {}
  const wd = date.getUTCDay();
  let bars = [];
  if (wd !== 6) { // Saturday has no data
    const base = `https://datafeed.dukascopy.com/datafeed/${symbol}/${date.getUTCFullYear()}/${String(date.getUTCMonth()).padStart(2, '0')}/${String(date.getUTCDate()).padStart(2, '0')}`;
    const { scale } = SYMBOLS[symbol]; const t0 = date.getTime();
    const bid = parse(await fetchFile(base + '/BID_candles_min_1.bi5'), scale, t0);
    const ask = parse(await fetchFile(base + '/ASK_candles_min_1.bi5'), scale, t0);
    const am = new Map(ask.map((a) => [a.t, a]));
    for (const b of bid) {
      const a = am.get(b.t); if (!a || (b.v === 0 && a.v === 0)) continue; // flat filler minutes
      bars.push({ t: b.t, bo: b.o, bh: b.h, bl: b.l, bc: b.c, ao: a.o, ah: a.h, al: a.l, ac: a.c });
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

module.exports = { SYMBOLS, day, range };
