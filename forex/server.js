// Forex desk: backtests (Dukascopy history), live paper trading (Exness prices), and an
// optional, off-by-default live execution path on Exness. One engine drives all three.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');
const { SYMBOLS, day: histDay, cryptoRange } = require('./lib/data');
const { Engine, metrics } = require('./lib/engine');
const { RISKCFG, ALL, PAPER, RETIRED, PAPER_ONLY, ALLX, BT, DAILY, NOBT, FIXSET } = require('./lib/strategies');
const NOLIVE = ['scalp', 'trendfix', 'trend', 'trend15', 'trend30', 'trend5', 'xpierce60', 'xsoldiers15', 'xdouble60', 'xrandom60', 'xovl', 'dtrend60', 'ddonch55', 'dtrend60lf', 'ddonch55lf', 'dbtc4h', 'dbtc1h', 'jarvis', ...DAILY]; // experiments are paper/backtest only
const { Exness } = require('./lib/exness');
const yahoo = require('./lib/yahoo');
const JV_LIB = require('./lib/jarvis');
const TG = require('./lib/telegram'); let BOT = null;
const DC_LIB = require('./lib/dc10'); const XM = require('./lib/xmom'); const LD_LIB = require('./lib/livedaily');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });
const STATE_FILE = path.join(DATA, 'state.json');
const PORT = Number(process.env.PORT || 8787);
const LIVE_ALLOWED = process.env.LIVE_TRADING === '1';

const DEFAULTS = {
  riskPct: 0.5, costs: 'standard', paperBalance: 10000,
  live: { trend: false, london: false, meanrev: false, dtrend60lf: false, ddonch55lf: false }, maxLots: 0.01, dailyLossUsd: 5, killed: false,
  liveDry: true, liveCapital: 3500, liveMaxDD: 0.15, liveDailyLossUsd: 300, // daily-trend live executor (lib/livedaily.js): dry-run until the owner switches it, capital the owner assigned, kill + flatten limits
};
let S;
try { S = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); S.config = { ...DEFAULTS, ...S.config, live: { ...DEFAULTS.live, ...(S.config || {}).live } }; }
catch { S = { config: { ...DEFAULTS }, paperTrades: [], liveTrades: [], decisions: [], startedAt: Date.now() }; }
let saveT = null;
function save() { if (saveT) return; saveT = setTimeout(() => { saveT = null; fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(S)); fs.renameSync(STATE_FILE + '.tmp', STATE_FILE); }, 2000); }
function log(type, msg) { if (BOT && (type === 'signal' || type === 'paper')) BOT.notify((type === 'signal' ? 'OPEN ' : 'CLOSED ') + msg); if (BOT && (type === 'live' || type === 'risk')) BOT.notify(type.toUpperCase() + ' ' + msg); S.decisions.unshift({ t: Date.now(), type, msg }); if (S.decisions.length > 300) S.decisions.length = 300; save(); }

const DC = DC_LIB.createDc10({ S, save, log }); // paper-only 10-coin 4h trend test (Binance 4h bars, virtual account)
const BASKET = XM.createBasket({ S, save, log }); // paper-only cross-coin momentum test (daily Binance closes, not the 1-minute engine)
// Trades whose record is known to be affected by the restart re-fill bug fixed on 2026-12-07 (entry moved to a later bar). Shown with a NOTE tag; keep them out of PASS counts.
const TAINT = { 'trend15@1796632260000': 'Entry moved by a server restart: the real signal fill was 3788.46 (08:15 UTC); the record shows 3793.62 (08:31 bar). Do not count in the PASS statistics.' };
const ACTIVE = ['XAUUSD', 'BTCUSD', 'ETHUSD']; // gold (all the intraday tests) + BTC/ETH (only the daily trend test dtrend60 trades them)
// One-time fresh start (gold only): the old state is kept as a file next to state.json, then paper results, open positions and the log start empty.
if (!S.goldFresh) {
  try { fs.writeFileSync(path.join(DATA, `state-archive-${Date.now()}.json`), JSON.stringify(S)); } catch {}
  S.paperTrades = []; S.openPos = []; S.decisions = []; S.lastBarT = 0; S.goldFresh = true; save();
}
// One-time fresh start (requested by the owner): closed paper trades and the log start empty, every balance back to the start amount. The old state is kept as a file next to state.json.
// Positions that are still OPEN keep running (they are live trades of the current rules, not history).
if (S.freshSet !== 2) {
  try { fs.writeFileSync(path.join(DATA, `state-archive-${Date.now()}.json`), JSON.stringify(S)); } catch {}
  S.paperTrades = []; S.decisions = []; S.freshSet = 2; save();
}
// One-time: risk per trade 1% (set by the owner; it was 2% in the saved state). Applies to new trades only; the open position keeps its size. Admin settings can still change it later.
if (S.riskSet !== 1) { S.config.riskPct = 1; S.riskSet = 1; save(); }

// One-time: live capital for the daily-trend executor = $3,500 (owner's decision). The saved config keeps old values, so changed defaults alone do not reach it. Dry-run setting is NOT touched here.
if (S.liveCapSet !== 1) { S.config.liveCapital = 3500; S.liveCapSet = 1; save(); }
// One-time (owner, 2026-12-11: "pehle bot se test, baad me live"): the live executor goes back to DRY-RUN and both strategy switches go off. Turning it on again needs the owner's explicit order.
if (S.liveDisarmSet !== 1) { S.config.liveDry = true; S.config.live = { ...S.config.live, dtrend60lf: false, ddonch55lf: false }; S.liveDisarmSet = 1; save(); }
// One-time clean start (owner, 2026-12-11): only the BTC/ETH daily trend accounts stay. Everything else (gold tests, stopped gold trend, cross-coin basket, old log) is removed from the live state; the full old state is kept as a file next to state.json.
if (S.cleanSet !== 1) {
  try { fs.writeFileSync(path.join(DATA, `state-archive-${Date.now()}.json`), JSON.stringify(S)); } catch {}
  const keep = (x) => PAPER.includes(x.strategy);
  S.paperTrades = (S.paperTrades || []).filter(keep); S.openPos = (S.openPos || []).filter(keep); S.decisions = []; S.xmom = null; S.testStart = Date.now(); S.cleanSet = 1; save();
}

let ADMIN = process.env.ADMIN_TOKEN;
if (!ADMIN) { const f = path.join(DATA, 'admin-token'); try { ADMIN = fs.readFileSync(f, 'utf8').trim(); } catch { ADMIN = crypto.randomBytes(12).toString('hex'); fs.writeFileSync(f, ADMIN, { mode: 0o600 }); } }

// ---------- Exness connection ----------
const X = { feed: 'none', status: 'no key', error: null, account: null, symbolMap: {}, prices: {}, conditions: {}, dayStartEquity: null, day: null };
let ex = null;
async function connectExness() {
  if (!process.env.EXN_API_KEY) { X.status = 'no key'; return; }
  try {
    ex = new Exness({ apiKey: process.env.EXN_API_KEY, privateKey: process.env.EXN_PRIVATE_KEY, accountId: process.env.EXN_ACCOUNT_ID, gateway: process.env.EXN_GATEWAY });
    await ex.connect(); X.account = await ex.account();
    const inst = await ex.req('GET', `/v1/configuration/accounts/${ex.acc}/instruments`);
    const names = (inst.instruments || inst || []).map((i) => (typeof i === 'string' ? i : i.instrument || i.name)).filter(Boolean);
    X.instNames = names;
    for (const s of Object.keys(SYMBOLS)) X.symbolMap[s] = names.find((n) => n === s) || names.find((n) => n.startsWith(s)) || s;
    X.status = 'connected'; X.error = null; log('exness', `Connected to account ${ex.acc}`);
  } catch (e) { X.status = 'error'; X.error = e.message; ex = null; log('error', `Exness: ${e.message}`); }
}

// ---------- 15-minute candles for the dashboard (Exness live, else Dukascopy history) ----------
const C15 = {}; const HIST = {};
function agg15(arr, b, cap = 1500) {
  const t = b.t - (b.t % 900000); const last = arr[arr.length - 1];
  const m = { o: (b.bo + b.ao) / 2, h: (b.bh + b.ah) / 2, l: (b.bl + b.al) / 2, c: (b.bc + b.ac) / 2, sp: b.ac - b.bc };
  if (last && last.t === t) { last.h = Math.max(last.h, m.h); last.l = Math.min(last.l, m.l); last.c = m.c; last.sp = m.sp; }
  else if (!last || t > last.t) { arr.push({ t, ...m }); if (arr.length > cap) arr.shift(); }
}
const addBar = (sym, b) => agg15(C15[sym] || (C15[sym] = []), b);
async function loadHist() {
  for (const sym of ACTIVE) {
    if (HIST[sym] && Date.now() - HIST[sym].at < 6 * 3600e3) continue;
    const out = []; const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    HIST[sym] = { at: Date.now(), bars: out }; // filled day by day so the chart shows partial history early
    for (let d = 15; d >= 1; d--) { try { for (const b of await histDay(sym, new Date(today - d * 864e5))) agg15(out, b); } catch {} }
  }
}
function candles(sym) {
  if ((C15[sym] || []).length > 50) return { src: X.feed, bars: C15[sym] };
  return { src: 'history', bars: HIST[sym]?.bars || [] };
}

// ---------- paper engine on live Exness bars ----------
let E = null; let warm = false; let WARM_AT = 0; let GAP = [];
// Only positions the bot itself opened while running (live) are shown and counted. They are saved, so a restart gets them back;
// positions the history replay would have opened (before the bot ran, or while it was down) are dropped, never shown as trades.
function keepOpen() { if (!E) return; S.openPos = [...E.open.values()].filter((p) => p.live).map((p) => JSON.parse(JSON.stringify(p))); save(); } const lastBar = {};
function newEngine() {
  RISKCFG.riskPct = S.config.riskPct;
  const e = new Engine({ balance: S.config.paperBalance, riskPct: S.config.riskPct, costs: ex ? 'real' : S.config.costs, strategies: PAPER, only: PAPER_ONLY, symbols: ACTIVE }); // Exness feed already carries the real bid/ask: add only the Raw Spread commission, no assumed spread on top
  e.onFill = () => { if (warm) keepOpen(); }; // a restart between fill and the next saved event used to re-fill the position on a later bar (different entry); now the filled state is saved at once
  e.onSignal = (sig) => { if (warm) { const p = E && E.open.get(sig.sym + sig.strategy); if (p) { p.live = true; keepOpen(); } log('signal', `${ALL[sig.strategy]().name}: ${sig.side.toUpperCase()} ${sig.sym} SL ${fmt(sig.sym, sig.sl)} TP ${fmt(sig.sym, sig.tp)}`); liveOpen(sig); } };
  e.onTrade = (tr) => { if (TAINT[tr.strategy + '@' + tr.t0]) tr.note = TAINT[tr.strategy + '@' + tr.t0]; if (!warm) { if (tr.live && S.lastBarT && tr.t1 > S.lastBarT) GAP.push({ ...tr, gap: true }); return; } // closed while the bot was down: replayed from real bars, kept so a restart cannot hide a loss
    S.paperTrades.unshift(tr); if (S.paperTrades.length > 2000) S.paperTrades.length = 2000; keepOpen(); log('paper', `${tr.strategy} ${tr.sym} ${tr.side} ${tr.why.toUpperCase()} ${tr.pnl >= 0 ? '+' : ''}$${tr.pnl.toFixed(2)}`); if (tr.why === 'time') liveClose(tr); else liveMap.delete(tr.strategy + tr.sym); save(); };
  return e;
}
const fmt = (sym, v) => v.toFixed(SYMBOLS[sym].scale === 1e5 ? 5 : 3);
// One price source for paper trading: Exness when connected, else Yahoo (see lib/yahoo.js).
const FEED_OFF = process.env.PRICE_FEED === 'off';
const FEED_ON = () => !FEED_OFF;
const feedName = () => (ex ? 'exness' : FEED_OFF ? 'none' : 'yahoo');
const feedCandles = (s, a, b) => (ex ? ex.candles(X.symbolMap[s], a, b) : SYMBOLS[s].src === 'crypto' ? cryptoRange(s, a.getTime(), b.getTime()) : yahoo.candles(s, a, b));
// Warm-up history per symbol. Strategies need days of bars before they can trade (trend: ~9 days of H1,
// London: 10 days of ranges), so crypto loads 20 days from Binance and FX uses cached Dukascopy days + Yahoo.
async function warmBars(s, to) {
  const out = []; const day0 = to.getTime() - (to.getTime() % 864e5);
  if (ex) { for (let d = 14; d >= 1; d--) out.push(...await ex.candles(X.symbolMap[s], new Date(to - d * 864e5), new Date(to - (d - 1) * 864e5))); return out; }
  if (SYMBOLS[s].src === 'crypto') {
    for (let d = 20; d >= 1; d--) out.push(...await histDay(s, new Date(day0 - d * 864e5)));
    out.push(...await cryptoRange(s, day0, to.getTime())); return out;
  }
  if (s !== 'XAUUSD') for (let d = 21; d >= 7; d--) out.push(...await histDay(s, new Date(day0 - d * 864e5), { cacheOnly: true })); // gold here is futures, never mix with spot history
  out.push(...await yahoo.candles(s, new Date(to - 6 * 864e5), to)); return out;
}
// Daily bars from Binance for the slow trend test (complete UTC days only).
async function binDaily(s, days) {
  const sy = s === 'BTCUSD' ? 'BTCUSDT' : 'ETHUSDT'; const day0 = Date.now() - (Date.now() % 864e5);
  const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sy}&interval=1d&startTime=${day0 - days * 864e5}&limit=1000`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('Binance ' + r.status); const k = await r.json();
  return k.filter((x) => x[0] < day0).map((x) => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] }));
}
// 4-hour bars from Binance for the BTC 4h trend test (complete bars only).
async function bin4h(n, sy = 'BTCUSDT', hours = 4) { const H4 = hours * 36e5, t0 = Date.now() - (Date.now() % H4);
  const r = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${sy}&interval=${hours}h&startTime=${t0 - n * H4}&limit=1000`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('Binance ' + r.status); return (await r.json()).filter((x) => x[0] < t0).map((x) => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4] })); }
async function warmup() {
  const fn = feedName(); if (fn === 'none') return; X.feed = fn;
  E = newEngine(); warm = false; GAP = [];
  // Realized balance = start balance + every closed paper trade ever recorded (state.json). Before this, a restart reset the balance to the
  // start value while the closed-trade list stayed, so REALIZED showed $0 next to a real closed profit.
  const realized = (k) => S.config.paperBalance + S.paperTrades.filter((t) => t.strategy === k).reduce((a, t) => a + t.pnl, 0);
  for (const k of Object.keys(E.acct)) E.acct[k] = realized(k); // replayed positions are sized on the real balance
  const to = new Date(); to.setUTCSeconds(0, 0);
  // daily-trend strategies need 60-120 days of daily bars; Exness serves M1 only, so earlier days come from Yahoo daily (gold = COMEX futures, used for returns/ATR only)
  const dly = DAILY.filter((k) => PAPER.includes(k)); // daily strategies that are currently in paper (none: gold-only paper trading)
  if (dly.length) for (const s of ['BTCUSD', 'ETHUSD', 'XAUUSD']) { try { const rows = (await yahoo.daily(s, 200)).filter((b) => b.t < Date.now() - (Date.now() % 864e5)); for (const k of dly) E.st[s + k].seed(rows); } catch (e) { log('error', `daily history ${s}: ${e.message}`); } }
  if (PAPER.includes('dbtc1h')) for (const s1 of ['BTCUSD', 'ETHUSD']) { try { const rows = await bin4h(900, s1.slice(0, 3) + 'USDT', 1); E.st[s1 + 'dbtc1h'].seed(rows); log('paper', `1h trend test ${s1}: seeded ${rows.length} 1h bars`); } catch (e) { log('error', `1h history ${s1}: ${e.message}`); } }
  if (PAPER.includes('dbtc4h')) for (const s4 of ['BTCUSD', 'ETHUSD']) { try { const rows = await bin4h(900, s4.slice(0, 3) + 'USDT'); E.st[s4 + 'dbtc4h'].seed(rows); log('paper', `4h trend test ${s4}: seeded ${rows.length} 4h bars`); } catch (e) { log('error', `4h history ${s4}: ${e.message}`); } }
  for (const s of ['BTCUSD', 'ETHUSD']) { try { const rows = await binDaily(s, 150); for (const k of ['dtrend60', 'ddonch55', 'dtrend60lf', 'ddonch55lf']) if (PAPER.includes(k)) E.st[s + k].seed(rows); log('paper', `daily trend tests ${s}: seeded ${rows.length} daily bars`); } catch (e) { log('error', `daily history ${s}: ${e.message}`); } }
  const merged = [];
  for (const s of ACTIVE) { try { for (const c of await warmBars(s, to)) merged.push([c.t, s, c]); } catch (e) { log('error', `history ${s}: ${e.message}`); } }
  merged.sort((x, y) => x[0] - y[0]);
  let restored = false; const restore = () => { restored = true; E.open.clear(); for (const p of S.openPos || []) if (PAPER.includes(p.strategy)) E.open.set(p.sym + p.strategy, p); };
  for (const [t, s, c] of merged) if (t < to - 60000 && t > (lastBar[s] || 0)) { if (!restored && S.lastBarT && t > S.lastBarT) restore(); E.bar(s, c); addBar(s, c); lastBar[s] = t; X.prices[s] = { bid: c.bc, ask: c.ac, t }; }
  if (!restored) restore();
  for (const [k, p] of [...E.open]) if (!p.live) E.open.delete(k); // nothing the bot did not place itself
  E.trades = []; // trades closed while replaying history are not real results
  for (const k of Object.keys(E.acct)) { E.acct[k] = realized(k); E.curve[k] = []; }
  for (const p of E.open.values()) if (!p.pending && p.fee) E.acct[p.strategy] -= p.fee; // entry fee of a position still open (matches how close() books it)
  if (GAP.length) { for (const tr of GAP) S.paperTrades.push(tr); S.paperTrades.sort((a, b) => b.t1 - a.t1); log('paper', `${GAP.length} trade(s) closed while the bot was restarting were recovered from the Exness bars (tagged GAP): ${GAP.map((t) => t.strategy + ' ' + t.sym + ' ' + (t.pnl >= 0 ? '+' : '') + '$' + t.pnl.toFixed(2)).join(', ')}`); GAP = []; save(); }
  keepOpen(); WARM_AT = Date.now(); warm = true; log('paper', `Warm-up done, paper trading on ${fn === 'yahoo' ? 'Binance (crypto) and Yahoo (FX, gold futures) prices' : 'Exness prices'}`);
}
async function poll() {
  if (!warm || feedName() !== X.feed) return;
  const now = Date.now(); const cur = now - (now % 60000);
  for (const s of ACTIVE) {
    try {
      const bars = await feedCandles(s, new Date(cur - 10 * 60000), new Date(cur));
      for (const c of bars) if (c.t < cur && c.t > (lastBar[s] || 0)) { E.bar(s, c); addBar(s, c); lastBar[s] = c.t; X.prices[s] = { bid: c.bc, ask: c.ac, t: c.t }; if (c.t > (S.lastBarT || 0)) { S.lastBarT = c.t; save(); } }
    } catch (e) { X.error = `${s}: ${e.message}`; }
  }
  const hr = Math.floor(cur / 3600000); if (hr !== JV.lastHr) { JV.lastHr = hr; jarvisThink().catch((e) => log('error', 'Jarvis: ' + e.message)); }
}

// ---------- JARVIS: AI agent decides the gold trades (paper only), once per closed H1 candle (logic in lib/jarvis.js) ----------
const JVA = JV_LIB.createAgent({ getE: () => E, isWarm: () => warm, S, X, C15, log, fmt, logFile: path.join(DATA, 'jarvis-log.jsonl'), fs });
const JV = JVA.JV; const jarvisThink = () => JVA.think();

// Assistant JARVIS stage 1 (Telegram). Dormant unless TELEGRAM_BOT_TOKEN is set; answers desk info only to TELEGRAM_OWNER_ID; cannot trade.
function deskText(kind) {
  const usd = (v) => (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toFixed(2);
  if (kind === 'open') { const o = E ? [...E.open.values()].filter((p) => !p.pending && p.live) : []; return o.length ? 'Open paper positions:\n' + o.map((p) => `${p.strategy} ${p.sym} ${p.side} ${p.lots} @ ${p.entry} SL ${p.sl} TP ${p.tp}`).join('\n') : 'No open paper positions.'; }
  if (kind === 'trades') return S.paperTrades.slice(0, 10).map((t) => `${new Date(t.t1).toISOString().slice(5, 16)} ${t.strategy} ${t.sym} ${t.side} ${t.why} ${usd(t.pnl)}`).join('\n') || 'No closed trades yet.';
  if (kind === 'jarvis') return (process.env.ANTHROPIC_API_KEY ? 'AI trader ON (paper).\n' : 'AI trader OFF (no ANTHROPIC_API_KEY).\n') + (JV.log.slice(-5).map((d) => JSON.stringify(d).slice(0, 220)).join('\n') || 'No decisions yet.');
  const by = {}; for (const t of S.paperTrades) { const b = by[t.strategy] || (by[t.strategy] = { n: 0, pnl: 0 }); b.n++; b.pnl += t.pnl; }
  const rows = Object.entries(by).map(([k, b]) => `${k}: ${b.n} trades ${usd(b.pnl)}`);
  return `Desk ${warm ? 'warm' : 'warming up'}; live trading OFF (paper only). Closed trades: ${S.paperTrades.length}.\n` + (rows.join('\n') || 'No closed trades yet.');
}
if (process.env.TELEGRAM_BOT_TOKEN) {
  BOT = TG.createBot({ token: process.env.TELEGRAM_BOT_TOKEN, ownerId: process.env.TELEGRAM_OWNER_ID || '', getStatus: deskText, log, claude: process.env.ANTHROPIC_API_KEY ? (sys, msgs) => TG.claudeChat(sys, msgs) : null });
  BOT.start(); log('admin', 'Telegram assistant started' + (process.env.TELEGRAM_OWNER_ID ? '' : ' (setup mode: no owner id yet)'));
  let lastRep = ''; setInterval(() => { const d = new Date(); const k = d.toISOString().slice(0, 10); if (d.getUTCHours() === 4 && k !== lastRep && warm) { lastRep = k; BOT.notify('Daily report\n' + deskText('status') + '\n' + deskText('open')); } }, 60000);
}

// ---------- live ticks for the dashboard (display only; the strategies still act on closed 1-minute bars) ----------
const LIVE = {};
function liveCrypto() {
  const BN = { BTCUSDT: 'BTCUSD', ETHUSDT: 'ETHUSD' }, CB = { 'BTC-USD': 'BTCUSD', 'ETH-USD': 'ETHUSD' }; let tries = 0;
  const connect = () => {
    const cb = tries >= 3; let ws, dead = false;
    const retry = () => { if (dead) return; dead = true; tries++; setTimeout(connect, Math.min(30000, 2000 * tries)); };
    try { ws = new WebSocket(cb ? 'wss://ws-feed.exchange.coinbase.com' : 'wss://data-stream.binance.vision/stream?streams=btcusdt@trade/ethusdt@trade'); } catch { return retry(); }
    ws.onopen = () => { if (cb) ws.send(JSON.stringify({ type: 'subscribe', product_ids: Object.keys(CB), channels: ['ticker'] })); };
    ws.onmessage = (e) => { try { const m = JSON.parse(e.data); tries = 0;
      if (cb) { if (m.type === 'ticker' && CB[m.product_id]) LIVE[CB[m.product_id]] = { px: +m.price, t: Date.now() }; }
      else if (m.data && m.data.e === 'trade' && BN[m.data.s]) LIVE[BN[m.data.s]] = { px: +m.data.p, t: Date.now() }; } catch {} };
    ws.onerror = retry; ws.onclose = retry;
  };
  connect();
}
function liveFx() {
  setInterval(async () => { if (ex) return; for (const s of ACTIVE) { try { const q = await yahoo.quote(s); if (q) LIVE[s] = { px: q.px, t: q.t }; } catch {} } }, 15000); // Yahoo gold is COMEX futures (~$25 above spot): fallback only, never next to Exness prices
}
// Newest Exness M1 candle every 5 s for the dashboard only (price, open P&L). Strategies still act on closed 1-minute bars in poll().
const LIVEQ = {};
const liveq = (s) => { const q = LIVEQ[s]; return q && Date.now() - q.at < 20e3 && Date.now() - q.t < 150e3 ? q : null; };
function liveGold() {
  let wait = 5000;
  const step = async () => {
    try {
      if (ex && warm) for (const s of ['XAUUSD']) {
        const to = new Date(), bars = await ex.candles(X.symbolMap[s], new Date(to.getTime() - 180000), to), c = bars[bars.length - 1];
        if (c) LIVEQ[s] = { bid: c.bc, ask: c.ac, t: c.t, at: Date.now() };
        wait = c && Date.now() - c.t < 150000 ? 5000 : 30000; // market closed: ease off
      }
    } catch { wait = Math.min(60000, wait * 2); }
    setTimeout(step, wait);
  };
  setTimeout(step, 8000);
}

// ---------- optional live execution (off unless LIVE_TRADING=1 and enabled per strategy) ----------
const liveMap = new Map(); // strategy+sym -> {positionId}
async function liveOpen(sig) {
  const c = S.config;
  if (!LIVE_ALLOWED || !ex || c.killed || NOLIVE.includes(sig.strategy) || !c.live[sig.strategy]) return; // experiments are paper/backtest only
  try {
    const st = await ex.snapshot(); const eq = Number(st.account_state?.equity);
    const today = new Date().toISOString().slice(0, 10);
    if (X.day !== today) { X.day = today; X.dayStartEquity = eq; }
    if (X.dayStartEquity - eq >= c.dailyLossUsd) { c.killed = true; log('risk', 'Live daily loss limit hit, live trading stopped'); save(); return; }
    const sym = X.symbolMap[sig.sym];
    const cond = X.conditions[sym] || (X.conditions[sym] = await ex.conditions(sym));
    const min = Number(cond.volume_min || 0.01), step = Number(cond.volume_step || 0.01);
    // size from real equity and risk %, capped by maxLots
    const dist = Math.abs((sig.side === 'buy' ? X.prices[sig.sym]?.ask : X.prices[sig.sym]?.bid) - sig.sl);
    const perLot = dist * SYMBOLS[sig.sym].contract / (sig.sym.startsWith('USD') ? sig.sl : 1);
    let lots = Math.floor(((eq * c.riskPct / 100) / perLot) / step) * step;
    lots = Math.min(lots, c.maxLots);
    if (!(lots >= min)) { log('live', `${sig.sym} skipped: equity $${eq.toFixed(2)} too small for ${c.riskPct}% risk at min ${min} lot`); return; }
    const before = new Set((st.positions || []).map((p) => p.position_id));
    const ack = await ex.openPosition({ sym, side: sig.side, volume: lots.toFixed(2), sl: fmt(sig.sym, sig.sl), tp: fmt(sig.sym, sig.tp), comment: `fx-${sig.strategy}` });
    log('live', `ORDER ${sig.side.toUpperCase()} ${sym} ${lots.toFixed(2)} lots sent (op ${ack.operation_id})`);
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const op = await ex.operation(ack.operation_id);
      if (op.status === 'pending') continue;
      if (op.status !== 'confirmed') { log('error', `Order ${op.status}: ${op.error_message || ''}`); return; }
      const after = await ex.snapshot();
      const p = (after.positions || []).find((x) => !before.has(x.position_id) && x.instrument === sym);
      if (p) liveMap.set(sig.strategy + sig.sym, p.position_id);
      S.liveTrades.unshift({ t: Date.now(), strategy: sig.strategy, sym, side: sig.side, lots, positionId: p?.position_id || null, price: p?.open_price ?? null });
      log('live', `FILLED ${sym} position ${p?.position_id || '?'}`); save(); return;
    }
    log('error', `Order ${ack.operation_id} still pending, check Exness`);
  } catch (e) { log('error', `Live order failed: ${e.message}`); }
}
async function liveClose(tr) {
  const id = liveMap.get(tr.strategy + tr.sym); if (!id || !ex) return;
  try { await ex.closePosition(id); liveMap.delete(tr.strategy + tr.sym); log('live', `CLOSE ${tr.sym} position ${id} (time stop)`); } catch (e) { log('error', `Live close failed: ${e.message}`); }
}

// ---------- backtest worker ----------
const workers = {}; // one worker per set: crypto (Binance, fast) and fx (Dukascopy, slow) run side by side
const SETS = ['crypto', 'fx', 'exn'];
function readJSON(f) { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { return null; } }
function startBacktest(months, costs, set) {
  if (workers[set]) return false;
  if (set === 'exn' && !process.env.EXN_API_KEY) return false; // needs the Exness key
  const w = workers[set] = fork(path.join(ROOT, 'backtest.js'), [String(months), costs, set], { stdio: 'ignore' });
  w.on('exit', (code) => {
    delete workers[set]; log('backtest', code === 0 ? `${set.toUpperCase()} backtest finished` : `${set.toUpperCase()} backtest failed, retrying in 30 min (downloads already saved are kept)`);
    if (code !== 0) setTimeout(() => { if (!readJSON(`backtest-${set}.json`)) startBacktest(months, costs, set); }, 1800000);
  });
  log('backtest', `${set.toUpperCase()} backtest started: ${months} months, ${costs} costs`); return true;
}

const LD = LD_LIB.createLive({ S, save, log, getEx: () => ex, getOpen: () => (E ? [...E.open.values()] : []), getPrice: (sym) => { const q = X.prices[sym]; return q ? (q.bid + q.ask) / 2 : null; }, getSpread: (sym) => { const q = X.prices[sym]; return q && q.bid > 0 ? (q.ask - q.bid) / q.bid : null; }, symbolMap: X.symbolMap, conditionsOf: async (sym) => X.conditions[sym] || (X.conditions[sym] = await ex.conditions(sym)), contract: (sym) => SYMBOLS[sym].contract, fmt, liveAllowed: LIVE_ALLOWED });
let ldSchemaLogged = false;
async function liveTick() { if (!warm || !ex) return; const plan = await LD.pass(); const raw = LD.status().raw; if (raw && !ldSchemaLogged) { ldSchemaLogged = true; log('live', `broker snapshot keys: account_state[${Object.keys(raw.accountState || {}).join(',')}] position[${Object.keys((raw.positions || [])[0] || {}).join(',') || 'none yet'}]`); } return plan; }
// Cost survey for the 10-coin test (read-only): what Exness really charges on each coin. Every 30 min it samples the bid/ask spread from the last 1-minute candle and keeps the
// instrument conditions (swap, min lot...). The dc10 backtest ASSUMED 0.10% (BTC/ETH) / 0.20% (others) per round trip and no swap; this measures it. No orders, no account data shown.
async function coinSurvey() { if (!ex || !X.instNames) return; S.coinCost = S.coinCost || {};
  S.coinNames = { total: X.instNames.length, match: X.instNames.filter((n) => /BTC|ETH|BNB|XRP|ADA|DOG|LTC|LINK|LNK|TRX|SOL/i.test(n)).slice(0, 80) };
  for (const c of DC_LIB.COINS) { try { const base = c + 'USD'; const inst = X.instNames.find((n) => n === base) || X.instNames.find((n) => n.startsWith(base)); const r = S.coinCost[c] = S.coinCost[c] || { n: 0, sum: 0, max: 0 };
      if (!inst) { r.inst = null; continue; } r.inst = inst;
      if (!r.cond) { const k = await ex.conditions(inst); r.cond = Object.fromEntries(Object.entries(k || {}).filter(([, v]) => v == null || typeof v !== 'object').slice(0, 40)); }
      const to = new Date(), bars = await ex.candles(inst, new Date(to.getTime() - 180000), to), b = bars[bars.length - 1];
      if (b && b.bc > 0) { const sp = (b.ac - b.bc) / b.bc; r.n++; r.sum += sp; r.max = Math.max(r.max, sp); r.last = sp; r.t = Date.now(); }
    } catch (e) { (S.coinCost[c] = S.coinCost[c] || { n: 0, sum: 0, max: 0 }).err = e.message.slice(0, 120); } }
  save(); }
// ---------- API ----------
function snapshot() {
  const paper = {};
  if (S.dc10) { const own = S.paperTrades.filter((t) => t.strategy === DC_LIB.KEY); paper[DC_LIB.KEY] = { name: DC.NAME, stopped: false, balance: S.dc10.equity, ...metrics(own.slice().reverse(), S.config.paperBalance) }; }
  if (S.xmom) { const own = S.paperTrades.filter((t) => t.strategy === XM.KEY); paper[XM.KEY] = { name: BASKET.NAME, stopped: false, balance: S.xmom ? S.xmom.equity : S.config.paperBalance, ...metrics(own.slice().reverse(), S.config.paperBalance) }; }
  for (const s of [...PAPER, ...RETIRED]) paper[s] = { name: ALL[s]().name, stopped: !PAPER.includes(s), balance: E && warm && E.acct[s] != null ? E.acct[s] : S.config.paperBalance + S.paperTrades.filter((t) => t.strategy === s).reduce((a, t) => a + t.pnl, 0), ...metrics(S.paperTrades.filter((t) => t.strategy === s).slice().reverse(), S.config.paperBalance) };
  const open = E ? [...E.open.values()].filter((p) => !p.pending).map((p) => ({ strategy: p.strategy, sym: p.sym, side: p.side, entry: p.entry, sl: p.sl, tp: p.tp, lots: p.lots, t: p.t, replay: !p.live, risk: p.risk, note: TAINT[p.strategy + '@' + p.t] || undefined, ...(() => { const q = liveq(p.sym) || X.prices[p.sym]; if (!q) return { px: null, upnl: null }; const px = p.side === 'buy' ? q.bid : q.ask; return { px, upnl: E.usd(p.sym, (px - p.entry) * (p.side === 'buy' ? 1 : -1), p.lots, px) - (p.fee || 0) }; })() })) : [];
  return {
    now: Date.now(), liveAllowed: LIVE_ALLOWED, warm,
    last: Object.fromEntries(ACTIVE.map((s) => { const c = candles(s); const b = c.bars[c.bars.length - 1]; const p = b && c.bars[Math.max(0, c.bars.length - 97)]; const lq0 = liveq(s); const l0 = lq0 ? { px: (lq0.bid + lq0.ask) / 2, t: lq0.at } : (!ex && FEED_ON() && LIVE[s]); const lv = l0 && Date.now() - l0.t < (SYMBOLS[s].src === 'crypto' ? 30e3 : 180e3) ? l0 : null; const px = lv ? lv.px : b && b.c; return [s, b ? { c: px, t: b.t, sp: b.sp, chg: (px - p.c) / p.c * 100, src: c.src, live: !!lv, lt: lv ? lv.t : null } : null]; })),
    feed: X.feed, exness: { status: X.status, error: X.error, account: X.account ? { id: X.account.account_id, currency: X.account.currency, leverage: X.account.leverage } : null, prices: X.prices, liveq: LIVEQ },
    live: (() => { const p = LD.status().plan; return { liveAllowed: LIVE_ALLOWED, dry: S.config.liveDry !== false, killed: !!S.config.killed, strategies: LD_LIB.LIVE_STRATS, enabled: LD_LIB.LIVE_STRATS.filter((k) => S.config.live && S.config.live[k]), plan: p ? { at: p.at, armed: p.armed, notes: p.notes, rows: p.rows.map((r) => ({ strategy: r.strategy, sym: r.sym, action: r.action, lots: r.lots, note: r.note, want: r.want && { side: r.want.side }, have: r.have && { side: r.have.side } })) } : null }; })(),
    xmom: S.xmom ? BASKET.status() : null, dc10: DC.status(), coinCost: S.coinCost || null, coinNames: S.coinNames || null, testStart: S.testStart || null, config: S.config, paper, open, paperTrades: S.paperTrades.slice(0, 150), liveTrades: S.liveTrades.slice(0, 50), decisions: S.decisions.slice(0, 120),
    backtest: Object.fromEntries([['running', Object.fromEntries(SETS.map((k) => [k, !!workers[k]]))], ['progress', Object.fromEntries(SETS.map((k) => [k, readJSON(`backtest-progress-${k}.json`)]))], ['result', Object.fromEntries(SETS.map((k) => [k, readJSON(`backtest-${k}.json`)]))]]),
  };
}
const send = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
const body = (req) => new Promise((ok) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch { ok({}); } }); });
const clients = new Set();
setInterval(() => { if (!clients.size) return; const d = `data: ${JSON.stringify(snapshot())}\n\n`; for (const r of clients) r.write(d); }, 2000);

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(snapshot())}\n\n`); clients.add(res); req.on('close', () => clients.delete(res)); return;
  }
  if (url.pathname === '/api/state') return send(res, 200, snapshot());
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'tf') return send(res, 200, readJSON('rrtf-xau.json') || { pending: true, progress: readJSON('rrtf-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'pat') return send(res, 200, readJSON('rrpat-xau.json') || { pending: true, progress: readJSON('rrpat-xau-progress.json') });
  if (url.pathname === '/api/jarvis') return send(res, 200, { on: !!process.env.ANTHROPIC_API_KEY, model: process.env.JARVIS_MODEL || 'claude-sonnet-5-5', decisions: JV.log.slice().reverse() });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'dt') return send(res, 200, readJSON('rrdt.json') || { pending: true });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'rt') return send(res, 200, readJSON('rrrt-xau.json') || { pending: true, progress: readJSON('rrrt-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'fix') return send(res, 200, readJSON('rrfix-xau.json') || { pending: true, progress: readJSON('rrfix-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'old') return send(res, 200, readJSON('rrold-xau.json') || { pending: true, progress: readJSON('rrold-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'fam') return send(res, 200, readJSON('rrfam-xau.json') || { pending: true, progress: readJSON('rrfam-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'sess') return send(res, 200, readJSON('rrsess-xau.json') || { pending: true, progress: readJSON('rrsess-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'smc') return send(res, 200, readJSON('rrsmc-xau.json') || { pending: true, progress: readJSON('rrsmc-xau-progress.json') });
  if (url.pathname === '/api/rrgrid' && url.searchParams.get('set') === 'xau') return send(res, 200, readJSON('rrgrid-xau.json') || { pending: true, progress: readJSON('rrgrid-xau-progress.json') });
  if (url.pathname === '/api/rrgrid') return send(res, 200, readJSON('rrgrid-fx.json') || { pending: true, progress: readJSON('rrgrid-progress.json') });
  if (url.pathname === '/api/backtest-trades') { const set = url.searchParams.get('set'); if (!SETS.includes(set)) return send(res, 400, { error: 'bad set' }); return send(res, 200, readJSON(`backtest-trades-${set}.json`) || []); }
  if (url.pathname === '/api/candles') { const sym = url.searchParams.get('sym'); if (!SYMBOLS[sym]) return send(res, 400, { error: 'bad sym' }); return send(res, 200, { sym, ...candles(sym) }); }
  if (url.pathname.startsWith('/api/admin/')) {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
    const tok = String(req.headers['x-admin-token'] || '');
    if (tok.length !== ADMIN.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(ADMIN))) return send(res, 401, { error: 'Wrong admin token' });
    const b = await body(req); const act = url.pathname.slice(11); const c = S.config;
    if (act === 'check') return send(res, 200, { ok: true });
    if (act === 'config') {
      for (const k of ['riskPct', 'paperBalance', 'maxLots', 'dailyLossUsd']) if (b[k] != null && Number.isFinite(Number(b[k])) && Number(b[k]) >= 0) c[k] = Number(b[k]);
      for (const k of ['liveCapital', 'liveDailyLossUsd']) if (b[k] != null && Number.isFinite(Number(b[k])) && Number(b[k]) > 0) c[k] = Number(b[k]);
      if (b.liveMaxDD != null && Number(b.liveMaxDD) > 0 && Number(b.liveMaxDD) <= 0.5) c.liveMaxDD = Number(b.liveMaxDD);
      if (typeof b.liveDry === 'boolean') { c.liveDry = b.liveDry; log('admin', b.liveDry ? 'Live executor set to DRY-RUN' : 'Live executor set to REAL ORDERS (needs LIVE_TRADING=1, strategy switch, not killed)'); }
      if (b.liveDaily && typeof b.liveDaily === 'object') for (const k of LD_LIB.LIVE_STRATS) if (typeof b.liveDaily[k] === 'boolean') c.live[k] = LIVE_ALLOWED && b.liveDaily[k];
      if (['standard', 'raw', 'stress'].includes(b.costs)) c.costs = b.costs;
      if (b.live && typeof b.live === 'object') for (const s of Object.keys(ALL)) if (!NOLIVE.includes(s) && typeof b.live[s] === 'boolean') c.live[s] = LIVE_ALLOWED && b.live[s];
      c.riskPct = Math.min(c.riskPct, 2); RISKCFG.riskPct = c.riskPct; log('admin', 'Settings updated'); save(); return send(res, 200, { ok: true });
    }
    if (act === 'flatten') { try { const n = await LD.flatten(); c.killed = true; save(); return send(res, 200, { ok: true, closed: n }); } catch (e) { return send(res, 500, { error: e.message }); } }
    if (act === 'kill') { c.killed = !!b.killed; log('admin', c.killed ? 'Live trading stopped' : 'Live trading allowed'); save(); return send(res, 200, { ok: true }); }
    if (act === 'backtest') { const sets = SETS.includes(b.set) ? [b.set] : SETS; const m = Math.max(1, Math.min(60, Number(b.months) || 24)), cs = ['raw', 'stress'].includes(b.costs) ? b.costs : 'standard'; const started = sets.filter((k) => startBacktest(m, cs, k)); return send(res, started.length ? 200 : 409, started.length ? { ok: true, started } : { error: 'Backtest already running' }); }
    if (act === 'reset') { S.xmom = null; S.dc10 = null; S.paperTrades = []; S.decisions = []; if (X.feed !== 'none') { Object.keys(lastBar).forEach((k) => delete lastBar[k]); for (const k of Object.keys(C15)) delete C15[k]; warmup().catch((e) => log('error', e.message)); } log('admin', 'Paper results reset'); save(); return send(res, 200, { ok: true }); }
    return send(res, 404, { error: 'unknown' });
  }
  const fp = path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname).replace(/^([/\\]*\.\.)+/, ''));
  if (!fp.startsWith(path.join(ROOT, 'public'))) return send(res, 403, {});
  fs.readFile(fp, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(fp)] || 'application/octet-stream') + '; charset=utf-8' }); res.end(buf);
  });
}).listen(PORT, () => console.log(`Forex desk on :${PORT}`));

(async () => {
  await connectExness();
  if (feedName() === 'none') { loadHist().catch(() => {}); setInterval(() => loadHist().catch(() => {}), 3600e3); }
  if (!FEED_OFF) liveFx(); // gold tick only (no crypto stream)
  liveGold();
  try { await warmup(); } catch (e) { log('error', `Warm-up failed: ${e.message}`); }
  if (!(C15.XAUUSD || []).length) { log('error', 'No live prices yet, charts use Dukascopy history'); loadHist().catch(() => {}); setInterval(() => loadHist().catch(() => {}), 3600e3); }
  setInterval(() => poll().catch(() => {}), 60000);
  setInterval(() => liveTick().catch(() => {}), 60000);
  // cross-coin basket test stopped on the clean start (2026-12-11); lib/xmom.js stays for research
  coinSurvey().catch(() => {}); setInterval(() => coinSurvey().catch(() => {}), 30 * 60e3);
  DC.tick(); setInterval(() => DC.tick(), 5 * 60e3); // 10-coin 4h trend paper test: acts once per closed 4h bar, refreshes open-position prices in between
  setInterval(() => { // key added later: switch from Yahoo to Exness prices
    if (!ex) connectExness().then(() => { if (ex) { Object.keys(lastBar).forEach((k) => delete lastBar[k]); for (const k of Object.keys(C15)) delete C15[k]; return warmup(); } }).catch(() => {});
  }, 300000);
  if (!readJSON('rrgrid-xau.json') && !workers.rrx) { const w = workers.rrx = fork(path.join(ROOT, 'rrxau.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrx; log('backtest', code === 0 ? 'Fixed SL/TP grid (gold only) finished' : 'Fixed SL/TP grid (gold only) failed (one-off research; reruns at next restart)'); }); log('backtest', 'Fixed SL/TP grid (gold only, 24 months) started'); } // one-off research run
  if (!readJSON('rrtf-xau.json') && !workers.rrt) { const w = workers.rrt = fork(path.join(ROOT, 'tfxau.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrt; log('backtest', code === 0 ? 'Gold trend on 5/15/30/60-minute bars finished' : 'Gold trend timeframe test failed (one-off research; reruns at next restart)'); }); log('backtest', 'Gold trend on 5/15/30/60-minute bars started'); } // one-off research run
  if (!readJSON('rrsmc-xau.json') && !workers.rrs) { const w = workers.rrs = fork(path.join(ROOT, 'smctd.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrs; log('backtest', code === 0 ? 'Top-down SMC test (gold) finished' : 'Top-down SMC test (gold) failed'); }); log('backtest', 'Gold trend on 5/15/30/60-minute bars started'); } // one-off research run
  if (!readJSON('rrpat-xau.json') && !workers.rrp) { const w = workers.rrp = fork(path.join(ROOT, 'patxau.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrp; log('backtest', code === 0 ? 'Chart and candlestick pattern test (gold) finished' : 'Chart and candlestick pattern test (gold) failed'); }); log('backtest', 'Gold trend on 5/15/30/60-minute bars started'); } // one-off research run
  if (!readJSON('rrsess-xau.json') && !workers.rrx) { const w = workers.rrx = fork(path.join(ROOT, 'sessrng.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrx; log('backtest', code === 0 ? 'Session range breakout test (gold) finished' : 'Session range breakout test (gold) failed'); }); log('backtest', 'Session range breakout test (gold) started'); } // one-off research run
  if (!readJSON('rrfam-xau.json') && !workers.rrf) { const w = workers.rrf = fork(path.join(ROOT, 'famxau.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrf; log('backtest', code === 0 ? 'Gold research batch 2 finished' : 'Gold research batch 2 failed'); }); log('backtest', 'Gold research batch 2 started'); } // one-off research run
  if (readJSON('rrfam-xau.json') && !readJSON('rrold-xau.json') && !workers.rro) { const w = workers.rro = fork(path.join(ROOT, 'oldgold.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rro; log('backtest', code === 0 ? 'Gold 2018-2024 regime check finished' : 'Gold 2018-2024 regime check failed'); }); log('backtest', 'Gold 2018-2024 regime check started'); } // one-off research run, only after batch 2
  if (!readJSON('rrfix-xau.json') && !workers.rrg) { const w = workers.rrg = fork(path.join(ROOT, 'fixgold.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrg; log('backtest', code === 0 ? 'Gold fixed 50/100-pip test finished' : 'Gold fixed 50/100-pip test failed'); }); log('backtest', 'Gold fixed 50/100-pip test started'); } // one-off research run
  if (!readJSON('rrrt-xau.json') && !workers.rrt) { const w = workers.rrt = fork(path.join(ROOT, 'retest.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrt; log('backtest', code === 0 ? 'Gold breakout-retest test finished' : 'Gold breakout-retest test failed'); }); log('backtest', 'Gold breakout-retest test started'); } // one-off research run
  if (!readJSON('rrdt.json') && !workers.rrd) { const w = workers.rrd = fork(path.join(ROOT, 'dtrend.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rrd; log('backtest', code === 0 ? 'Multi-market daily trend test finished' : 'Multi-market daily trend test failed'); }); log('backtest', 'Multi-market daily trend test started'); } // one-off research run
  if (!readJSON('rrgrid-fx.json') && !workers.rr) { const w = workers.rr = fork(path.join(ROOT, 'rrgrid.js'), [], { stdio: 'ignore' }); w.on('exit', (code) => { delete workers.rr; log('backtest', code === 0 ? 'Fixed SL/TP grid (FX + gold) finished' : 'Fixed SL/TP grid failed (one-off research; reruns at next restart)'); }); log('backtest', 'Fixed SL/TP grid (FX + gold, 24 months) started'); } // one-off research run
  for (const k of SETS) { const r = readJSON(`backtest-${k}.json`); if ((!r || (k === 'fx' ? FIXSET : Object.keys(k === 'exn' ? Object.fromEntries(Object.entries(ALLX).filter(([n]) => !NOBT.includes(n))) : BT)).some((s) => !(r.strategies || {})[s]) || !readJSON(`backtest-trades-${k}.json`)) && !workers[k]) startBacktest(24, k === 'fx' ? 'standard' : S.config.costs, k); } // also re-run a result that predates a new strategy
})();
process.on('SIGTERM', () => { for (const w of Object.values(workers)) w.kill(); fs.writeFileSync(STATE_FILE, JSON.stringify(S)); process.exit(0); });
