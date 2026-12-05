// Polymarket 5m crypto up/down — PAPER trading engine + dashboard server.
// No real orders are ever placed. Node >= 22, no dependencies.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA, 'state.json');
const TOKEN_FILE = path.join(DATA, 'admin-token');
const PORT = Number(process.env.PORT || 8787);
fs.mkdirSync(DATA, { recursive: true });

const ASSETS = { btc: 'BTC-USD', eth: 'ETH-USD', sol: 'SOL-USD', xrp: 'XRP-USD' };
const WINDOW = 300; // seconds

const DEFAULT_CONFIG = {
  assets: ['btc', 'eth', 'sol', 'xrp'],
  startingBalance: 1000,
  stakeUsd: 20,             // max USDC per paper fill
  maxPerMarketUsd: 40,      // max USDC exposure per market
  minEdge: 0.03,            // required edge per share after fees (USDC)
  minSecondsLeft: 20,
  maxSecondsLeft: 240,
  fillDelayMs: 600,         // simulated latency between signal and fill
  basisBps: 3,              // Coinbase vs Chainlink basis noise, added to model sd
  volFloorBps: 0.5,         // min per-second vol (bps)
  dailyLossLimit: 100,
  calibrationAt: 60,        // seconds before close to snapshot model vs market
  oneSidePerMarket: true,   // never hold UP and DOWN in the same market
  killed: false,
};

// ---------- persistence (single source of truth) ----------
function freshState(cfg) {
  return {
    config: cfg,
    account: { balance: cfg.startingBalance, realized: 0, fees: 0, startedAt: Date.now() },
    positions: [],   // open + settled paper fills
    calibration: [], // {slug, asset, t, model, market, outcome}
    decisions: [],
    equity: [],      // [ts, equity]
  };
}
let S;
try { S = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); S.config = { ...DEFAULT_CONFIG, ...S.config }; }
catch { S = freshState({ ...DEFAULT_CONFIG }); }
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(S));
    fs.renameSync(tmp, STATE_FILE);
  }, 2000);
}
let ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) {
  try { ADMIN_TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); }
  catch { ADMIN_TOKEN = crypto.randomBytes(12).toString('hex'); fs.writeFileSync(TOKEN_FILE, ADMIN_TOKEN, { mode: 0o600 }); }
}

function log(type, msg, extra = {}) {
  S.decisions.unshift({ t: Date.now(), type, msg, ...extra });
  if (S.decisions.length > 400) S.decisions.length = 400;
}

// ---------- spot feed (Coinbase) ----------
// Per-second samples: spot[asset] = Map(sec -> last price)
const spot = {}; const spotLast = {}; const feed = { spot: 'down', book: 'down', lastSpotAt: 0, lastBookAt: 0 };
for (const a of Object.keys(ASSETS)) spot[a] = new Map();
function connectSpot() {
  const ws = new WebSocket('wss://ws-feed.exchange.coinbase.com');
  ws.onopen = () => {
    feed.spot = 'up';
    ws.send(JSON.stringify({ type: 'subscribe', product_ids: Object.values(ASSETS), channels: ['ticker'] }));
  };
  ws.onmessage = (e) => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type !== 'ticker') return;
    const a = Object.keys(ASSETS).find((k) => ASSETS[k] === m.product_id);
    if (!a) return;
    const p = Number(m.price); const now = Date.now();
    spotLast[a] = p; feed.lastSpotAt = now;
    spot[a].set(Math.floor(now / 1000), p);
  };
  ws.onclose = () => { feed.spot = 'down'; setTimeout(connectSpot, 2000); };
  ws.onerror = () => {};
}
// carry last price forward each second so every second has a sample
setInterval(() => {
  const sec = Math.floor(Date.now() / 1000);
  for (const a of Object.keys(ASSETS)) {
    if (spotLast[a] && !spot[a].has(sec)) spot[a].set(sec, spotLast[a]);
    for (const k of spot[a].keys()) { if (k < sec - 1200) spot[a].delete(k); else break; }
  }
}, 250);

function avgSpot(a, fromSec, toSec) {
  let sum = 0, n = 0;
  for (let s = fromSec; s <= toSec; s++) { const p = spot[a].get(s); if (p) { sum += p; n++; } }
  return n ? { avg: sum / n, coverage: n / (toSec - fromSec + 1) } : null;
}
function volPerSec(a) { // stdev of 1s log returns over last 10 min
  const now = Math.floor(Date.now() / 1000); const r = [];
  let prev = null;
  for (let s = now - 600; s <= now; s++) { const p = spot[a].get(s); if (p && prev) r.push(Math.log(p / prev)); if (p) prev = p; }
  if (r.length < 60) return null;
  const m = r.reduce((x, y) => x + y, 0) / r.length;
  const v = r.reduce((x, y) => x + (y - m) ** 2, 0) / (r.length - 1);
  return Math.max(Math.sqrt(v), S.config.volFloorBps / 1e4);
}

// ---------- markets (Polymarket Gamma) ----------
const markets = new Map(); // slug -> market
async function getJSON(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
async function discover() {
  const now = Math.floor(Date.now() / 1000); const cur = now - (now % WINDOW);
  for (const a of S.config.assets) {
    for (const start of [cur, cur + WINDOW]) {
      const slug = `${a}-updown-5m-${start}`;
      if (markets.has(slug)) continue;
      try {
        const ev = (await getJSON(`https://gamma-api.polymarket.com/events?slug=${slug}`))[0];
        const m = ev && ev.markets && ev.markets[0];
        if (!m) continue;
        const tokens = JSON.parse(m.clobTokenIds); const outs = JSON.parse(m.outcomes);
        markets.set(slug, {
          slug, asset: a, start, end: start + WINDOW, question: m.question,
          upToken: tokens[outs.indexOf('Up')], downToken: tokens[outs.indexOf('Down')],
          feeRate: m.feesEnabled ? Number(m.feeSchedule?.rate ?? 0) : 0,
          lookback: Number(m.cryptoMarketConfig?.twapLookbackSeconds || 60),
          ref: null, series: [], calibrated: false, resolved: null,
        });
        bookResubscribe();
      } catch (e) { /* retry next pass */ }
    }
  }
  for (const [slug, m] of markets) if (m.end < now - 3600 && m.resolved) markets.delete(slug);
}

// ---------- order books (Polymarket CLOB ws) ----------
const books = new Map(); // token -> {bids: Map, asks: Map}
let bookWs = null; let subscribed = '';
function tokensWanted() {
  const now = Date.now() / 1000; const t = [];
  for (const m of markets.values()) if (m.end > now - 5 && m.start < now + WINDOW + 5) t.push(m.upToken, m.downToken);
  return t;
}
function bookResubscribe() {
  const want = tokensWanted().sort().join(',');
  if (want === subscribed && bookWs) return;
  subscribed = want;
  if (bookWs) { bookWs.onclose = null; try { bookWs.close(); } catch {} }
  if (!want) return;
  const ws = new WebSocket('wss://ws-subscriptions-clob.polymarket.com/ws/market');
  bookWs = ws;
  ws.onopen = () => { feed.book = 'up'; ws.send(JSON.stringify({ assets_ids: want.split(','), type: 'market' })); };
  ws.onmessage = (e) => {
    if (e.data === 'PONG') return;
    let msg; try { msg = JSON.parse(e.data); } catch { return; }
    feed.lastBookAt = Date.now();
    for (const m of Array.isArray(msg) ? msg : [msg]) {
      if (m.event_type === 'book' || (m.bids && m.asks)) {
        books.set(m.asset_id, {
          bids: new Map(m.bids.map((l) => [Number(l.price), Number(l.size)])),
          asks: new Map(m.asks.map((l) => [Number(l.price), Number(l.size)])),
        });
      } else if (m.price_changes) {
        for (const c of m.price_changes) {
          const b = books.get(c.asset_id); if (!b) continue;
          const side = c.side === 'BUY' ? b.bids : b.asks; const p = Number(c.price); const s = Number(c.size);
          if (s === 0) side.delete(p); else side.set(p, s);
        }
      }
    }
  };
  ws.onclose = () => { feed.book = 'down'; bookWs = null; subscribed = ''; setTimeout(bookResubscribe, 2000); };
  ws.onerror = () => {};
}
setInterval(() => { try { bookWs && bookWs.readyState === 1 && bookWs.send('PING'); } catch {} }, 10000);
function top(token) {
  const b = books.get(token); if (!b) return null;
  const bid = Math.max(0, ...b.bids.keys()); const asks = [...b.asks.keys()];
  return { bid: bid || null, ask: asks.length ? Math.min(...asks) : null };
}
// Walk asks up to limit price, spending at most usd. Returns {shares, cost, avg}
function walkAsks(token, usd, limit) {
  const b = books.get(token); if (!b) return null;
  const levels = [...b.asks.entries()].sort((x, y) => x[0] - y[0]);
  let shares = 0, cost = 0;
  for (const [p, size] of levels) {
    if (p > limit || cost >= usd) break;
    const take = Math.min(size, (usd - cost) / p);
    shares += take; cost += take * p;
  }
  return shares > 0 ? { shares, cost, avg: cost / shares } : null;
}

// ---------- model ----------
const Phi = (x) => { // standard normal CDF
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
};
// Resolution: TWAP over last L seconds of the window >= reference (TWAP over L seconds before start).
function fairUp(m, nowSec) {
  const a = m.asset; const S0 = m.ref; const St = spotLast[a]; const sig = volPerSec(a);
  if (!S0 || !St || !sig) return null;
  const L = m.lookback; const tau = m.end - nowSec;
  let mean, varPx;
  if (tau > L) { mean = St; varPx = St * St * sig * sig * (tau - (2 * L) / 3); }
  else {
    const known = avgSpot(a, m.end - L, Math.floor(nowSec));
    const K = known ? known.avg : St;
    mean = ((L - tau) * K + tau * St) / L;
    varPx = St * St * sig * sig * (tau ** 3) / (3 * L * L);
  }
  const basis = St * S.config.basisBps / 1e4;
  const sd = Math.sqrt(Math.max(varPx, 0) + basis * basis);
  return { p: Phi((mean - S0) / sd), sig, mean, sd };
}

// ---------- engine ----------
const pending = new Set();
function heldSide(slug) { const p = S.positions.find((x) => x.slug === slug && !x.settled); return p ? p.side : null; }
function exposure(slug) { return S.positions.filter((p) => p.slug === slug && !p.settled).reduce((x, p) => x + p.cost + p.fee, 0); }
function todayLoss() {
  const d0 = new Date(); d0.setUTCHours(0, 0, 0, 0);
  return -S.positions.filter((p) => p.settled && p.settledAt >= d0.getTime()).reduce((x, p) => x + p.pnl, 0);
}
function tick() {
  const now = Date.now() / 1000; const sec = Math.floor(now); const c = S.config;
  for (const m of markets.values()) {
    if (!c.assets.includes(m.asset)) continue;
    // reference: needs full coverage of the lookback before start
    if (m.ref == null && sec >= m.start) {
      const r = avgSpot(m.asset, m.start - m.lookback, m.start - 1);
      m.ref = r && r.coverage > 0.9 ? r.avg : 0; // 0 = no reliable reference (bot started late)
      if (!m.ref) log('skip', `${m.slug}: no reference price (started late)`, { slug: m.slug });
    }
    if (sec < m.start || sec >= m.end || !m.ref) continue;
    const f = fairUp(m, now); if (!f) continue;
    const up = top(m.upToken) || {}; const dn = top(m.downToken) || {};
    m.series.push([sec, spotLast[m.asset], f.p, up.bid, up.ask, dn.bid, dn.ask]);
    if (m.series.length > WINDOW + 5) m.series.shift();
    const left = m.end - now;
    m.live = { fair: f.p, sig: f.sig, left, up, dn,
      edgeUp: up.ask ? f.p - up.ask - m.feeRate * up.ask * (1 - up.ask) : null,
      edgeDn: dn.ask ? 1 - f.p - dn.ask - m.feeRate * dn.ask * (1 - dn.ask) : null };
    if (!m.calibrated && left <= c.calibrationAt && up.bid && up.ask) {
      m.calibrated = true;
      S.calibration.push({ slug: m.slug, asset: m.asset, t: Date.now(), model: f.p, market: (up.bid + up.ask) / 2, outcome: null });
      if (S.calibration.length > 5000) S.calibration.shift();
    }
    if (c.killed || left < c.minSecondsLeft || left > c.maxSecondsLeft) continue;
    // one side per market: pick the better edge, never take the opposite of what is held or pending
    const held = heldSide(m.slug);
    const cands = ['up', 'dn']
      .map((side) => ({ side, edge: side === 'up' ? m.live.edgeUp : m.live.edgeDn }))
      .filter((x) => x.edge != null && x.edge >= c.minEdge)
      .filter((x) => !c.oneSidePerMarket || ((!held || held === x.side) && !pending.has(m.slug + (x.side === 'up' ? 'dn' : 'up'))))
      .sort((a, b) => b.edge - a.edge);
    if (c.oneSidePerMarket && !cands.length && held) {
      const opp = held === 'up' ? m.live.edgeDn : m.live.edgeUp;
      if (opp != null && opp >= c.minEdge && !m.flipLogged) { m.flipLogged = true; log('block', `${m.asset.toUpperCase()} ${held === 'up' ? 'DOWN' : 'UP'} blocked, already holding ${held === 'up' ? 'UP' : 'DOWN'}`, { slug: m.slug }); }
    }
    for (const { side, edge } of c.oneSidePerMarket ? cands.slice(0, 1) : cands) {
      const key = m.slug + side; if (pending.has(key)) continue;
      const room = c.maxPerMarketUsd - exposure(m.slug);
      if (room < 1 || S.account.balance < 1) continue;
      pending.add(key);
      log('signal', `${m.asset.toUpperCase()} ${side === 'up' ? 'UP' : 'DOWN'} edge ${(edge * 100).toFixed(1)}¢ fair ${(side === 'up' ? f.p : 1 - f.p).toFixed(3)}`, { slug: m.slug });
      setTimeout(() => { fill(m, side); pending.delete(key); }, c.fillDelayMs);
    }
  }
  const eq = equity();
  if (!S.equity.length || sec - S.equity[S.equity.length - 1][0] / 1000 >= 30) {
    S.equity.push([Date.now(), eq]); if (S.equity.length > 20000) S.equity.shift();
  }
  if (!c.killed && todayLoss() >= c.dailyLossLimit) { c.killed = true; log('risk', `Daily loss limit hit, bot stopped`); }
  save();
}
function fill(m, side) {
  const c = S.config; const now = Date.now() / 1000;
  const f = fairUp(m, now); if (!f || now >= m.end) return;
  const held = heldSide(m.slug);
  if (c.oneSidePerMarket && held && held !== side) { log('block', `${m.asset.toUpperCase()} ${side.toUpperCase()} blocked at fill, holding ${held.toUpperCase()}`, { slug: m.slug }); return; }
  const fair = side === 'up' ? f.p : 1 - f.p; const token = side === 'up' ? m.upToken : m.downToken;
  // marketable limit: highest price that still clears minEdge after fee
  let limit = 0;
  for (let p = 0.99; p >= 0.01; p = Math.round((p - 0.001) * 1000) / 1000) {
    if (fair - p - m.feeRate * p * (1 - p) >= c.minEdge) { limit = p; break; }
  }
  const usd = Math.min(c.stakeUsd, c.maxPerMarketUsd - exposure(m.slug), S.account.balance);
  const w = limit ? walkAsks(token, usd, limit) : null;
  if (!w || w.shares < 5) { log('miss', `${m.asset.toUpperCase()} ${side.toUpperCase()} edge gone after ${c.fillDelayMs}ms`, { slug: m.slug }); return; }
  const fee = Math.round(w.shares * m.feeRate * w.avg * (1 - w.avg) * 1e5) / 1e5;
  S.account.balance -= w.cost + fee; S.account.fees += fee;
  S.positions.unshift({ id: crypto.randomUUID(), slug: m.slug, asset: m.asset, side, t: Date.now(), secondsLeft: Math.round(m.end - now),
    shares: w.shares, avg: w.avg, cost: w.cost, fee, fairAtFill: fair, settled: false, won: null, pnl: null });
  log('fill', `BUY ${m.asset.toUpperCase()} ${side === 'up' ? 'UP' : 'DOWN'} ${w.shares.toFixed(1)} @ ${w.avg.toFixed(3)} fee $${fee.toFixed(3)}`, { slug: m.slug });
  save();
}
async function settle() {
  const now = Date.now() / 1000;
  for (const m of markets.values()) {
    if (m.resolved || now < m.end + 20) continue;
    try {
      const ev = (await getJSON(`https://gamma-api.polymarket.com/events?slug=${m.slug}`))[0];
      const mk = ev.markets[0]; const prices = JSON.parse(mk.outcomePrices); const outs = JSON.parse(mk.outcomes);
      const upP = Number(prices[outs.indexOf('Up')]);
      if (!mk.closed || (upP !== 1 && upP !== 0)) continue;
      m.resolved = upP === 1 ? 'up' : 'dn';
      for (const c of S.calibration) if (c.slug === m.slug) c.outcome = upP;
      for (const p of S.positions) if (p.slug === m.slug && !p.settled) {
        p.settled = true; p.won = p.side === m.resolved; p.settledAt = Date.now();
        const payout = p.won ? p.shares : 0;
        p.pnl = payout - p.cost - p.fee; S.account.balance += payout; S.account.realized += p.pnl;
        log('settle', `${p.asset.toUpperCase()} ${p.side === 'up' ? 'UP' : 'DOWN'} ${p.won ? 'WON' : 'LOST'} ${p.pnl >= 0 ? '+' : ''}$${p.pnl.toFixed(2)}`, { slug: m.slug });
      }
      save();
    } catch {}
  }
}
function equity() {
  const open = S.positions.filter((p) => !p.settled).reduce((x, p) => {
    const t = top(p.side === 'up' ? markets.get(p.slug)?.upToken : markets.get(p.slug)?.downToken);
    return x + p.shares * (t && t.bid ? t.bid : p.avg);
  }, 0);
  return S.account.balance + open;
}

// ---------- stats ----------
function stats() {
  const done = S.positions.filter((p) => p.settled);
  const wins = done.filter((p) => p.won).length;
  const cal = S.calibration.filter((c) => c.outcome != null);
  const brier = (k) => cal.length ? cal.reduce((x, c) => x + (c[k] - c.outcome) ** 2, 0) / cal.length : null;
  const buckets = Array.from({ length: 10 }, (_, i) => ({ lo: i / 10, n: 0, model: 0, hits: 0 }));
  for (const c of cal) { const b = buckets[Math.min(9, Math.floor(c.model * 10))]; b.n++; b.model += c.model; b.hits += c.outcome; }
  const pnls = done.map((p) => p.pnl); const mean = pnls.length ? pnls.reduce((a, b) => a + b, 0) / pnls.length : 0;
  const sd = pnls.length > 1 ? Math.sqrt(pnls.reduce((a, b) => a + (b - mean) ** 2, 0) / (pnls.length - 1)) : 0;
  return {
    trades: S.positions.length, settled: done.length, open: S.positions.length - done.length,
    winRate: done.length ? wins / done.length : null, avgPnl: done.length ? mean : null,
    tStat: sd > 0 ? mean / (sd / Math.sqrt(pnls.length)) : null,
    brierModel: brier('model'), brierMarket: brier('market'), calN: cal.length,
    buckets: buckets.map((b) => ({ lo: b.lo, n: b.n, model: b.n ? b.model / b.n : null, hit: b.n ? b.hits / b.n : null })),
    todayLoss: todayLoss(),
  };
}
function snapshot() {
  const now = Date.now() / 1000;
  const live = [...markets.values()].filter((m) => m.start <= now && m.end > now && S.config.assets.includes(m.asset))
    .sort((a, b) => a.asset.localeCompare(b.asset))
    .map((m) => ({ slug: m.slug, asset: m.asset, start: m.start, end: m.end, ref: m.ref, feeRate: m.feeRate, live: m.live || null, series: m.series }));
  return {
    now: Date.now(), feed: { ...feed, spotAge: Date.now() - feed.lastSpotAt, bookAge: Date.now() - feed.lastBookAt },
    spot: spotLast, config: S.config, account: { ...S.account, equity: equity() }, stats: stats(), live,
    positions: S.positions.slice(0, 200), decisions: S.decisions.slice(0, 120), equity: S.equity.slice(-2000),
  };
}

// ---------- http ----------
const clients = new Set();
setInterval(() => {
  if (!clients.size) return;
  const data = `data: ${JSON.stringify(snapshot())}\n\n`;
  for (const res of clients) res.write(data);
}, 1000);
const NUM_KEYS = ['startingBalance', 'stakeUsd', 'maxPerMarketUsd', 'minEdge', 'minSecondsLeft', 'maxSecondsLeft', 'fillDelayMs', 'basisBps', 'volFloorBps', 'dailyLossLimit', 'calibrationAt'];
function readBody(req) { return new Promise((ok) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { ok({}); } }); }); }
function send(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); }
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(res); req.on('close', () => clients.delete(res)); return;
  }
  if (url.pathname === '/api/state') return send(res, 200, snapshot());
  if (url.pathname.startsWith('/api/admin/')) {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const tok = String(req.headers['x-admin-token'] || '');
    if (tok.length !== ADMIN_TOKEN.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(ADMIN_TOKEN))) return send(res, 401, { error: 'Wrong admin token' });
    const body = await readBody(req); const act = url.pathname.slice(11);
    if (act === 'check') return send(res, 200, { ok: true });
    if (act === 'config') {
      for (const k of NUM_KEYS) if (body[k] != null && Number.isFinite(Number(body[k]))) S.config[k] = Number(body[k]);
      if (typeof body.oneSidePerMarket === 'boolean') S.config.oneSidePerMarket = body.oneSidePerMarket;
      if (Array.isArray(body.assets)) S.config.assets = body.assets.filter((a) => ASSETS[a]);
      log('admin', 'Settings updated'); save(); return send(res, 200, { ok: true, config: S.config });
    }
    if (act === 'kill') { S.config.killed = !!body.killed; log('admin', S.config.killed ? 'Bot stopped' : 'Bot started'); save(); return send(res, 200, { ok: true }); }
    if (act === 'reset') { S = freshState(S.config); S.config.killed = false; log('admin', 'Paper account reset'); save(); return send(res, 200, { ok: true }); }
    return send(res, 404, { error: 'unknown action' });
  }
  const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const fp = path.join(ROOT, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  if (!fp.startsWith(path.join(ROOT, 'public'))) return send(res, 403, {});
  fs.readFile(fp, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(fp)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type + '; charset=utf-8' }); res.end(buf);
  });
}).listen(PORT, () => {
  console.log(`Paper bot dashboard: http://localhost:${PORT}`);
  console.log(`Admin token: ${ADMIN_TOKEN}  (stored in data/admin-token)`);
});

connectSpot();
discover(); setInterval(discover, 10000);
setInterval(tick, 1000);
setInterval(settle, 15000);
setInterval(bookResubscribe, 5000);
process.on('SIGINT', () => { fs.writeFileSync(STATE_FILE, JSON.stringify(S)); process.exit(0); });
process.on('SIGTERM', () => { fs.writeFileSync(STATE_FILE, JSON.stringify(S)); process.exit(0); });
