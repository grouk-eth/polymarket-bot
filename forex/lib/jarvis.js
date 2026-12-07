// JARVIS: an AI agent (Claude) that looks at the gold chart as DATA (no images) once per closed H1 candle and decides BUY / SELL / WAIT / CLOSE with its own SL and TP.
// Paper only, never live. The AI chooses the trade; the CODE sizes it (1% risk from the SL the AI picked) and enforces hard limits so one bad answer cannot hurt:
//   SL distance $1.5-$40, TP distance $1.5-$120, one position at a time, max 4 new trades per UTC day, stop for the day after -3% (paper), no trade when the feed is stale.
// Needs ANTHROPIC_API_KEY in the server environment; without it Jarvis stays off and nothing is sent anywhere. Only gold prices and the desk's own paper trades are sent.
'use strict';
const MODEL = () => process.env.JARVIS_MODEL || 'claude-sonnet-5-5';
const SYSTEM = `You are JARVIS, a disciplined discretionary gold (XAUUSD) trader running a PAPER account. You see the market only as numbers (candles, levels, volatility, your open position and recent results).
Decide what to do right now, at the close of an H1 candle: BUY, SELL, WAIT, or CLOSE (exit your open position at the next open). You choose your own entry idea, stop loss and take profit as PRICES.
Rules you must respect: one position at a time; stop distance $1.5-$40 and target distance $1.5-$120 from the current price; costs are about $0.30 spread plus commission per round trip, so tiny stops are punished; waiting is a valid and often correct choice.
Be honest about uncertainty: if there is no clear edge, answer WAIT. Think about structure, trend on H4/D1, volatility (ATR), session (London/New York), and where your stop is invalidated.
Answer with ONLY a JSON object, no other text: {"action":"BUY|SELL|WAIT|CLOSE","sl":<price or null>,"tp":<price or null>,"max_hold_hours":<number 1-48>,"confidence":<0-1>,"reason":"<max 60 words>"}`;

const r2 = (x) => Math.round(x * 100) / 100;
function aggregate(bars15, minutes) { // bars15: [{t,o,h,l,c}] 15-minute mid candles, oldest first -> candles of `minutes`
  const ms = minutes * 60000, out = [];
  for (const b of bars15) { const t = b.t - (b.t % ms); const last = out[out.length - 1];
    if (last && last.t === t) { last.h = Math.max(last.h, b.h); last.l = Math.min(last.l, b.l); last.c = b.c; } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c }); }
  return out;
}
function atr(c, n = 14) { if (c.length < n + 1) return null; let s = 0; for (let i = c.length - n; i < c.length; i++) s += Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c)); return s / n; }
const row = (b) => [new Date(b.t).toISOString().slice(5, 16).replace('T', ' '), r2(b.o), r2(b.h), r2(b.l), r2(b.c)];

function snapshot({ bars15, bid, ask, open, recent, now }) {
  const closedH1 = aggregate(bars15, 60).filter((b) => b.t + 3600000 <= now); // only fully closed candles
  const h4 = aggregate(bars15, 240).filter((b) => b.t + 4 * 3600000 <= now), d1 = aggregate(bars15, 1440).filter((b) => b.t + 864e5 <= now);
  const m15 = bars15.filter((b) => b.t + 900000 <= now);
  const a = atr(closedH1); const prev = d1[d1.length - 1];
  return { time_utc: new Date(now).toISOString().slice(0, 16), price: { bid: r2(bid), ask: r2(ask), spread: r2(ask - bid) }, atr14_h1: a && r2(a), previous_day: prev && { high: r2(prev.h), low: r2(prev.l), close: r2(prev.c) },
    open_position: open || null, last_results: recent,
    candles_format: '[time_utc, open, high, low, close]; oldest first',
    d1_last_10: d1.slice(-10).map(row), h4_last_30: h4.slice(-30).map(row), h1_last_60: closedH1.slice(-60).map(row), m15_last_24: m15.slice(-24).map(row) };
}
function parse(text) { const m = /\{[\s\S]*\}/.exec(text || ''); if (!m) return null; try { return JSON.parse(m[0]); } catch { return null; } }
// Hard limits. Returns {ok, why, sig}
function validate(d, price, bid, ask) {
  if (!d || typeof d.action !== 'string') return { ok: false, why: 'unreadable answer' };
  const a = d.action.toUpperCase(); if (a === 'WAIT' || a === 'CLOSE') return { ok: true, action: a };
  if (a !== 'BUY' && a !== 'SELL') return { ok: false, why: 'unknown action' };
  const sl = Number(d.sl), tp = Number(d.tp); if (!Number.isFinite(sl) || !Number.isFinite(tp)) return { ok: false, why: 'missing SL/TP' };
  const buy = a === 'BUY', sd = buy ? price - sl : sl - price, td = buy ? tp - price : price - tp;
  if (!(sd >= 1.5 && sd <= 40)) return { ok: false, why: `SL distance $${r2(sd)} outside 1.5-40` };
  if (!(td >= 1.5 && td <= 120)) return { ok: false, why: `TP distance $${r2(td)} outside 1.5-120` };
  const hold = Math.min(48, Math.max(1, Number(d.max_hold_hours) || 24));
  return { ok: true, action: a, sig: { side: buy ? 'buy' : 'sell', sl, tp, maxBars: Math.round(hold * 60), maxCostFrac: 0.25 }, sd: r2(sd), td: r2(td), rr: r2(td / sd) };
}
async function ask(snap, fetchFn = fetch) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) return { off: true };
  const r = await fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(90000),
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL(), max_tokens: 700, system: SYSTEM, messages: [{ role: 'user', content: 'Market snapshot (JSON):\n' + JSON.stringify(snap) + '\n\nYour decision (JSON only):' }] }) });
  if (!r.ok) throw new Error('Anthropic API ' + r.status + ' ' + (await r.text()).slice(0, 160));
  const j = await r.json(); const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  return { text, decision: parse(text), usage: j.usage, model: j.model };
}

// The agent loop. ctx = { getE, isWarm, S, X, C15, log, fmt, logFile, fs, fetchFn? } so it can be tested offline with a fake engine and a fake API.
function createAgent(ctx) {
  const JV = { busy: false, lastHr: Math.floor(Date.now() / 3600000), log: [], offWarned: false, day: null, signals: 0 };
  async function think() {
    const { S, X, C15, log, fmt } = ctx; const E = ctx.getE();
    if (JV.busy || !ctx.isWarm() || !E) return;
    if (!process.env.ANTHROPIC_API_KEY) { if (!JV.offWarned) { JV.offWarned = true; log('jarvis', 'Jarvis is off: no ANTHROPIC_API_KEY on the server'); } return; }
    const sym = 'XAUUSD', k = sym + 'jarvis', q = X.prices[sym]; if (!q || Date.now() - q.t > 180000) return; // feed stale / market closed
    JV.busy = true;
    try {
      const now = Date.now(), midnight = now - (now % 864e5); if (JV.day !== midnight) { JV.day = midnight; JV.signals = 0; }
      const mine = S.paperTrades.filter((t) => t.strategy === 'jarvis'); const dayPnl = mine.filter((t) => t.t1 >= midnight).reduce((a, t) => a + t.pnl, 0);
      const cur = E.open.get(k); const mid = (q.bid + q.ask) / 2;
      const open = cur ? (cur.pending ? { status: 'order placed, fills at the next candle open', side: cur.side, sl: cur.sl, tp: cur.tp } : { side: cur.side, entry: cur.entry, sl: cur.sl, tp: cur.tp, lots: cur.lots, unrealised_usd: Math.round(E.usd(sym, cur.side === 'buy' ? q.bid - cur.entry : cur.entry - q.ask, cur.lots, mid)), since_utc: new Date(cur.t).toISOString().slice(5, 16).replace('T', ' ') }) : null;
      const recent = mine.slice(0, 5).map((t) => ({ side: t.side, entry: t.entry, exit: t.exit, how: t.why, pnl_usd: Math.round(t.pnl) }));
      const snap = snapshot({ bars15: C15[sym] || [], bid: q.bid, ask: q.ask, open, recent, now });
      const r = await ask(snap, ctx.fetchFn); const d = r.decision; const v = validate(d, mid, q.bid, q.ask);
      let done = 'none';
      if (v.ok && (v.action === 'BUY' || v.action === 'SELL')) {
        if (cur) done = 'ignored: a position is already open';
        else if (JV.signals >= 4) done = 'ignored: 4 trades already today';
        else if (dayPnl <= -0.03 * S.config.paperBalance) done = 'ignored: daily loss stop (-3%)';
        else { JV.signals++; E.open.set(k, { ...v.sig, pending: true, sym, strategy: 'jarvis' }); E.onSignal({ sym, strategy: 'jarvis', ...v.sig, t: now }); done = 'order placed'; }
      } else if (v.ok && v.action === 'CLOSE') { if (cur && !cur.pending && !cur.exitNext) { cur.exitNext = true; cur.then = null; done = 'closing at the next open'; } else done = 'ignored: nothing to close'; }
      else if (!v.ok) done = 'rejected: ' + v.why;
      const rec = { t: now, action: v.ok ? v.action : (d && d.action) || '?', sl: d && d.sl, tp: d && d.tp, hold_h: d && d.max_hold_hours, confidence: d && d.confidence, reason: d && d.reason, result: done, rr: v.rr, tokens: r.usage && (r.usage.input_tokens + '+' + r.usage.output_tokens), model: r.model };
      JV.log.push(rec); if (JV.log.length > 100) JV.log.shift(); try { ctx.fs.appendFileSync(ctx.logFile, JSON.stringify(rec) + '\n'); } catch {}
      if (done === 'order placed' || done.startsWith('closing')) log('jarvis', `${rec.action} ${sym} SL ${rec.sl != null ? fmt(sym, Number(rec.sl)) : '-'} TP ${rec.tp != null ? fmt(sym, Number(rec.tp)) : '-'}: ${String(rec.reason || '').slice(0, 160)}`);
      return rec;
    } finally { JV.busy = false; }
  }
  return { JV, think };
}
module.exports = { snapshot, validate, ask, parse, aggregate, createAgent, SYSTEM };
