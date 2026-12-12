// Three well-known rule sets. None is assumed to work: the backtest decides.
// Each strategy gets closed bars of its timeframe (mid prices) and returns at most one signal:
// { side: 'buy'|'sell', sl, tp, maxBars? } — prices are mid; the simulator applies bid/ask.
'use strict';

function ema(prev, x, n) { return prev == null ? x : prev + (2 / (n + 1)) * (x - prev); }

// Wilder ATR over closed bars
class ATR {
  constructor(n) { this.n = n; this.v = null; this.prevC = null; this.k = 0; }
  push(b) {
    const tr = this.prevC == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - this.prevC), Math.abs(b.l - this.prevC));
    this.prevC = b.c; this.k++;
    this.v = this.v == null ? tr : this.v + (tr - this.v) / this.n;
    return this.k >= this.n ? this.v : null;
  }
}

// 1) Trend: H1, EMA50 > EMA200 filter + 20-bar Donchian breakout. SL 2 ATR, TP 4 ATR.
function trend() {
  let e50 = null, e200 = null, n = 0; const hist = []; const atr = new ATR(14);
  return {
    id: 'trend', name: 'Trend breakout', tf: 60,
    onBar(b) {
      n++; e50 = ema(e50, b.c, 50); e200 = ema(e200, b.c, 200); const a = atr.push(b);
      const prev = hist.slice(-20); hist.push(b); if (hist.length > 30) hist.shift();
      if (n < 220 || !a || prev.length < 20) return null;
      const hi = Math.max(...prev.map((x) => x.h)), lo = Math.min(...prev.map((x) => x.l));
      if (e50 > e200 && b.c > hi) return { side: 'buy', sl: b.c - 2 * a, tp: b.c + 4 * a };
      if (e50 < e200 && b.c < lo) return { side: 'sell', sl: b.c + 2 * a, tp: b.c - 4 * a };
      return null;
    },
  };
}

// 2) London breakout: range of 00:00–07:00 UTC; trade first break 07:00–10:00; SL other side; TP 1.5R; exit 16:00.
function london() {
  let day = null, hi = -Infinity, lo = Infinity, traded = false; const ranges = [];
  return {
    id: 'london', name: 'London breakout', tf: 15,
    onBar(b) {
      const d = new Date(b.t); const dk = d.toISOString().slice(0, 10); const hr = d.getUTCHours() + d.getUTCMinutes() / 60;
      if (dk !== day) { if (day && hi > lo) { ranges.push(hi - lo); if (ranges.length > 20) ranges.shift(); } day = dk; hi = -Infinity; lo = Infinity; traded = false; }
      const end = hr + 0.25; // bar close time
      if (end <= 7) { hi = Math.max(hi, b.h); lo = Math.min(lo, b.l); return null; }
      if (traded || end > 10 || !(hi > lo) || ranges.length < 10) return null;
      const avg = ranges.reduce((x, y) => x + y, 0) / ranges.length; const w = hi - lo;
      if (w > 1.5 * avg || w < 0.3 * avg) return null;
      const bars = Math.round((16 - end) * 4);
      if (b.c > hi) { traded = true; return { side: 'buy', sl: lo, tp: b.c + 1.5 * (b.c - lo), maxBars: bars * 15 }; }
      if (b.c < lo) { traded = true; return { side: 'sell', sl: hi, tp: b.c - 1.5 * (hi - b.c), maxBars: bars * 15 }; }
      return null;
    },
  };
}

// 3) Mean reversion: M15 Bollinger(20,2) + RSI(14) in the quiet session 21:00–06:00 UTC.
function meanrev() {
  const closes = []; const atr = new ATR(14); let gain = null, loss = null, prevC = null;
  return {
    id: 'meanrev', name: 'Night mean-reversion', tf: 15,
    onBar(b) {
      const a = atr.push(b);
      if (prevC != null) { const ch = b.c - prevC; gain = gain == null ? Math.max(ch, 0) : (gain * 13 + Math.max(ch, 0)) / 14; loss = loss == null ? Math.max(-ch, 0) : (loss * 13 + Math.max(-ch, 0)) / 14; }
      prevC = b.c; closes.push(b.c); if (closes.length > 20) closes.shift();
      if (closes.length < 20 || !a || gain == null) return null;
      const hr = new Date(b.t + 15 * 60000).getUTCHours();
      if (!(hr >= 21 || hr < 6)) return null;
      const m = closes.reduce((x, y) => x + y, 0) / 20; const sd = Math.sqrt(closes.reduce((x, y) => x + (y - m) ** 2, 0) / 20);
      const rsi = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
      if (b.c < m - 2 * sd && rsi < 30) return { side: 'buy', sl: b.c - 1.5 * a, tp: m, maxBars: 8 * 15 };
      if (b.c > m + 2 * sd && rsi > 70) return { side: 'sell', sl: b.c + 1.5 * a, tp: m, maxBars: 8 * 15 };
      return null;
    },
  };
}

// 4) 1-minute momentum scalp (EURUSD, XAUUSD, BTCUSD only: the lowest-cost symbols). A bar at least 1.5 ATR wide that
// closes beyond the 20-bar high/low, in the direction of EMA20 vs EMA50, in the liquid hours. SL 1 ATR, TP 1.5 ATR,
// 15-minute time stop, 10-bar cooldown. maxCostFrac: skip the trade when spread + commission would eat more than 25% of the stop distance.
function scalp(sym) {
  const SYMS = ['EURUSD', 'XAUUSD', 'BTCUSD'];
  const atr = new ATR(14); const hist = []; let e20 = null, e50 = null, n = 0, cool = 0;
  return {
    id: 'scalp', name: '1-min momentum scalp', tf: 1,
    onBar(b) {
      n++; e20 = ema(e20, b.c, 20); e50 = ema(e50, b.c, 50); const a = atr.push(b);
      const prev = hist.slice(-20); hist.push(b); if (hist.length > 30) hist.shift(); if (cool > 0) cool--;
      if (!SYMS.includes(sym) || n < 60 || !a || prev.length < 20 || cool > 0) return null;
      const hr = new Date(b.t).getUTCHours(); if (hr < 7 || hr >= (sym === 'BTCUSD' ? 21 : 17)) return null;
      if (b.h - b.l < 1.5 * a) return null;
      const hi = Math.max(...prev.map((x) => x.h)), lo = Math.min(...prev.map((x) => x.l));
      if (b.c > hi && e20 > e50) { cool = 10; return { side: 'buy', sl: b.c - a, tp: b.c + 1.5 * a, maxBars: 15, maxCostFrac: 0.25 }; }
      if (b.c < lo && e20 < e50) { cool = 10; return { side: 'sell', sl: b.c + a, tp: b.c - 1.5 * a, maxBars: 15, maxCostFrac: 0.25 }; }
      return null;
    },
  };
}

// 5) Same entries as "trend", but fixed exits: SL 50 pips, TP 100 pips (FX and gold only; a "pip" is meaningless for crypto).
// Gold pip = 0.1 (so $5 / $10). Added as a variant to test the fixed-pip idea against the ATR-based exits, not to replace them.
function trendfix(sym) {
  const PIP = { EURUSD: 0.0001, GBPUSD: 0.0001, USDJPY: 0.01, XAUUSD: 0.1 };
  const base = trend();
  return {
    id: 'trendfix', name: 'Trend, fixed 50/100 pips', tf: 60,
    onBar(b) {
      const sig = base.onBar(b); const pip = PIP[sym];
      if (!sig || !pip) return null;
      return sig.side === 'buy' ? { side: 'buy', sl: b.c - 50 * pip, tp: b.c + 100 * pip } : { side: 'sell', sl: b.c + 50 * pip, tp: b.c - 100 * pip };
    },
  };
}

// 6) Research only (backtest, never paper/live): the same breakout rule on 5 / 15 / 30-minute bars, to test whether a
// shorter timeframe than H1 helps. Rule and numbers were fixed before looking at any result (no tuning): 20-bar high/low
// breakout in the direction of EMA20 vs EMA50, bar range at least 1 ATR, liquid hours only (07-17 UTC, BTC to 21),
// SL 1.5 ATR, TP 2.25 ATR (1.5R), time stop after 24 bars, cooldown 6 bars, skip if costs exceed 25% of the stop.
function mom(tf) {
  return (sym) => {
    const atr = new ATR(14); const hist = []; let e20 = null, e50 = null, n = 0, cool = 0;
    return {
      id: 'mom' + tf, name: `${tf}-min breakout`, tf,
      onBar(b) {
        n++; e20 = ema(e20, b.c, 20); e50 = ema(e50, b.c, 50); const a = atr.push(b);
        const prev = hist.slice(-20); hist.push(b); if (hist.length > 30) hist.shift(); if (cool > 0) cool--;
        if (n < 60 || !a || prev.length < 20 || cool > 0) return null;
        const hr = new Date(b.t).getUTCHours(); if (hr < 7 || hr >= (sym === 'BTCUSD' || sym === 'ETHUSD' ? 21 : 17)) return null;
        if (b.h - b.l < a) return null;
        const hi = Math.max(...prev.map((x) => x.h)), lo = Math.min(...prev.map((x) => x.l));
        const o = { maxBars: 24 * tf, maxCostFrac: 0.25 };
        if (b.c > hi && e20 > e50) { cool = 6; return { side: 'buy', sl: b.c - 1.5 * a, tp: b.c + 2.25 * a, ...o }; }
        if (b.c < lo && e20 < e50) { cool = 6; return { side: 'sell', sl: b.c + 1.5 * a, tp: b.c - 2.25 * a, ...o }; }
        return null;
      },
    };
  };
}

// 7) Slow trend following on DAILY bars (UTC day), BTC / ETH / gold only (FX trend did not work in the research test).
// Long if the close is above the close LB days ago, short if below; hold until the sign flips (exit at the next open and
// reverse). Disaster stop 2 x ATR(20 daily); sized at half the normal risk because it holds for weeks.
// History: seed() takes earlier daily bars (Yahoo) because Exness serves M1 only; bars at or before the last seeded day are ignored.
function tsmom(LB) {
  return (sym) => {
    const SYMS = ['BTCUSD', 'ETHUSD', 'XAUUSD']; const bars = []; let lastT = -Infinity;
    const take = (b) => { if (b.t <= lastT) return; lastT = b.t; bars.push(b); if (bars.length > LB + 40) bars.shift(); };
    return {
      id: 'tsmom' + LB, name: `Daily trend ${LB}d`, tf: 1440,
      seed(rows) { for (const b of rows) take(b); },
      onBar(b) {
        const had = bars.length; take(b); if (bars.length === had && bars[bars.length - 1] !== b) return null;
        if (!SYMS.includes(sym) || bars.length < LB + 2) return null;
        const c = b.c, ref = bars[bars.length - 1 - LB].c; if (!(ref > 0) || c === ref) return null;
        let a = 0; for (let i = bars.length - 20; i < bars.length; i++) { const x = bars[i], pc = bars[i - 1].c; a += Math.max(x.h - x.l, Math.abs(x.h - pc), Math.abs(x.l - pc)); } a /= 20;
        const o = { reverse: true, riskScale: 0.5 };
        return c > ref ? { side: 'buy', sl: c - 2 * a, tp: c + 40 * a, ...o } : { side: 'sell', sl: c + 2 * a, tp: c - 40 * a, ...o };
      },
    };
  };
}

// The same trend breakout on 15- and 30-minute bars (same bar counts as H1), run in paper on gold only: research on 24 months of gold showed it held up on both (tfxau.js).
// 5-minute version with lookbacks scaled to span the same hours as the H1 rules (EMA 50/200, Donchian 20, ATR 14 on H1 = x12 bars); identical to tfxau.js 'tf5-time'.
const trendScaled = (tf, k, id, name) => () => {
  const ema = (prev, x, n) => (prev == null ? x : prev + (2 / (n + 1)) * (x - prev));
  let e50 = null, e200 = null, n = 0, atr = null, atrN = 0, prevC = null; const hist = []; const A = Math.round(14 * k), D = Math.round(20 * k);
  return { id, name, tf, onBar(b) {
    n++; e50 = ema(e50, b.c, 50 * k); e200 = ema(e200, b.c, 200 * k);
    const tr = prevC == null ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - prevC), Math.abs(b.l - prevC)); prevC = b.c; atrN++;
    atr = atr == null ? tr : atr + (tr - atr) / A; const a = atrN >= A ? atr : null;
    const prev = hist.slice(-D); hist.push(b); if (hist.length > D + 10) hist.shift();
    if (n < 220 * k || !a || prev.length < D) return null;
    const hi = Math.max(...prev.map((x) => x.h)), lo = Math.min(...prev.map((x) => x.l));
    if (e50 > e200 && b.c > hi) return { side: 'buy', sl: b.c - 2 * a, tp: b.c + 4 * a };
    if (e50 < e200 && b.c < lo) return { side: 'sell', sl: b.c + 2 * a, tp: b.c - 4 * a };
    return null;
  } };
};
const trendTf = (tf, id, name) => () => { const o = trend(); o.tf = tf; o.id = id; o.name = name; return o; };
// Pattern tests from patxau.js (none PASSED; the best by selection t-stat run in paper as labelled experiments, plus one random-entry control to compare against)
const PAT = require('../patxau');
const patPaper = (key, test, name) => () => ({ ...PAT.TESTS.find((t) => t.id === test).make(), id: key, name });
// Overnight long (22:00-07:00 UTC, Mon-Thu), fixed stop 50 pips ($5) / target 100 pips ($10), from famxau.js batch 3 (f_ov_long). It FAILED the hold-out rule (n=19) and mostly reflects gold's uptrend: a labelled TEST account only.
const FAMX = require('../famxau');
const ovPaper = (key, name) => () => { const s = FAMX.mk.ov('buy')(); const o = s.onBar; return { ...s, id: key, name, onBar(b) { const g = o.call(s, b); if (!g) return g; return { side: 'buy', sl: b.c - 5, tp: b.c + 10, maxBars: 480, maxCostFrac: 0.25 }; } }; };
// Daily trend, volatility-targeted (the rule tested in dtrend.js, tsmom60: long if close > close 60 days ago, else short; target 10% annual vol on the trailing 60 days, cap 2x).
// Sizing: the desk sizes by stop distance, so a far DISASTER stop (18% of price) is used and riskScale is set so the position notional = weight x equity (size is fixed at entry/flip,
// which tested the same as daily rebalancing). The stop is a safety net, not part of the rule. Seeded with Binance daily bars at start-up.
const RISKCFG = { riskPct: 1 }; // set by the server from the desk setting
function dtrend(LB) {
  return (sym) => {
    const bars = []; let lastT = -Infinity;
    const take = (b) => { if (b.t <= lastT) return; lastT = b.t; bars.push(b); if (bars.length > LB + 70) bars.shift(); };
    return {
      id: 'dtrend' + LB, name: `Daily trend ${LB}d, vol-targeted (BTC/ETH, TEST)`, tf: 1440,
      seed(rows) { for (const b of rows) take(b); },
      onBar(b) {
        const had = bars.length; take(b); if (bars.length === had && bars[bars.length - 1] !== b) return null;
        if (!['BTCUSD', 'ETHUSD'].includes(sym) || bars.length < LB + 2) return null;
        const c = b.c, ref = bars[bars.length - 1 - LB].c; if (!(ref > 0) || c === ref) return null;
        let s = 0, s2 = 0; const n = 60; for (let i = bars.length - n; i < bars.length; i++) { const r = bars[i].c / bars[i - 1].c - 1; s += r; s2 += r * r; }
        const vol = Math.sqrt(Math.max(s2 / n - (s / n) ** 2, 0)) * Math.sqrt(365); if (!(vol > 0)) return null;
        const w = Math.min(2, 0.10 / vol); const o = { reverse: true, riskScale: w * 0.18 * 100 / RISKCFG.riskPct };
        return c > ref ? { side: 'buy', sl: c * 0.82, tp: c * 10, ...o } : { side: 'sell', sl: c * 1.18, tp: c * 0.1, ...o };
      },
    };
  };
}
// Daily Donchian 55/20 trend (dtrend.js donch55): long after a close above the prior 55-day high, short after a close below the prior 55-day low; exit to flat on the prior 20-day
// opposite extreme. Same vol-targeted sizing as dtrend60. The rule's position state is rebuilt from the seeded daily bars, so it is already in sync when the desk starts.
function ddonch() {
  return (sym) => {
    const bars = []; let lastT = -Infinity, pos = 0;
    const take = (b) => { if (b.t <= lastT) return false; lastT = b.t; const n = bars.length;
      if (n >= 55) { let hi = -Infinity, lo = Infinity, h20 = -Infinity, l20 = Infinity; for (let k = n - 55; k < n; k++) { hi = Math.max(hi, bars[k].h); lo = Math.min(lo, bars[k].l); } for (let k = n - 20; k < n; k++) { h20 = Math.max(h20, bars[k].h); l20 = Math.min(l20, bars[k].l); }
        if (b.c > hi) pos = 1; else if (b.c < lo) pos = -1; else if (pos === 1 && b.c < l20) pos = 0; else if (pos === -1 && b.c > h20) pos = 0; }
      bars.push(b); if (bars.length > 120) bars.shift(); return true; };
    return {
      id: 'ddonch55', name: 'Daily Donchian 55/20, vol-targeted (BTC/ETH, TEST)', tf: 1440,
      seed(rows) { for (const b of rows) take(b); },
      onBar(b) {
        if (!take(b) || !['BTCUSD', 'ETHUSD'].includes(sym) || bars.length < 62) return null;
        if (pos === 0) return { flat: true };
        const c = b.c; let s = 0, s2 = 0; const n = 60; for (let i = bars.length - n; i < bars.length; i++) { const r = bars[i].c / bars[i - 1].c - 1; s += r; s2 += r * r; }
        const vol = Math.sqrt(Math.max(s2 / n - (s / n) ** 2, 0)) * Math.sqrt(365); if (!(vol > 0)) return null;
        const w = Math.min(2, 0.10 / vol); const o = { reverse: true, riskScale: w * 0.18 * 100 / RISKCFG.riskPct };
        return pos === 1 ? { side: 'buy', sl: c * 0.82, tp: c * 10, ...o } : { side: 'sell', sl: c * 1.18, tp: c * 0.1, ...o };
      },
    };
  };
}
// BTC 4-hour Donchian 20/10 + ADX + EMA200 trend (research batch 12, b12.js: 217 trades since 2020, mean +0.68R, t 2.82 - a pass at the edge, BTC only; ETH failed).
// ETH added 2026-12-11 after the owner chose to stay on Exness (only BTC and ETH trade there): ETH alone was below the bar (t 1.88) but positive in both halves; BTC+ETH together: 455 trades, mean +0.49R, t 3.13 (a subset picked after the 10-coin test, so weaker evidence).
// Entry on the closed 4h bar: close above the previous 20-bar high, above EMA200, ADX(14) > 22 -> long (short mirrored). Stop 2 x ATR(14) from the signal close, no target.
// Exit: flat at the next open after a close beyond the opposite 10-bar band. Sized by the desk's normal risk % per trade (1R = the stop distance), like the backtest.
// After a restart the rule state is rebuilt from the seeded 4h bars, but it does NOT join a trade that is already running by the rule: it waits for the next fresh signal.
function dbtc4h(tf = 240, id = 'dbtc4h', name = 'BTC+ETH 4h Donchian 20/10 + ADX (TEST)', rs = 1) {
  return (sym) => {
    const bars = []; let lastT = -Infinity, pos = null, last = 0, e = null, n = 0, trA = 0, pdA = 0, mdA = 0, atr = null, adx = null, dxS = 0, dxN = 0; const K = 2 / 201, N = 14;
    const ext = (len, f, init) => { let m = init; for (let k = bars.length - len; k < bars.length; k++) m = f(m, bars[k]); return m; };
    const take = (b) => { if (b.t <= lastT) return null; lastT = b.t; let out = null; const p = bars[bars.length - 1];
      if (p) { const tr = Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)), up = b.h - p.h, dn = p.l - b.l, pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
        if (n < N) { trA += tr; pdA += pdm; mdA += mdm; } else { trA += tr - trA / N; pdA += pdm - pdA / N; mdA += mdm - mdA / N; }
        if (n >= N - 1) { atr = trA / N; const pdi = trA ? 100 * pdA / trA : 0, mdi = trA ? 100 * mdA / trA : 0, dx = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0; if (dxN < N) { dxS += dx; dxN++; adx = dxN === N ? dxS / N : null; } else adx = (adx * (N - 1) + dx) / N; } }
      e = e == null ? b.c : b.c * K + e * (1 - K); n++;
      if (bars.length >= 20) { const hh20 = ext(20, (m, x) => Math.max(m, x.h), -Infinity), ll20 = ext(20, (m, x) => Math.min(m, x.l), Infinity), hh10 = ext(10, (m, x) => Math.max(m, x.h), -Infinity), ll10 = ext(10, (m, x) => Math.min(m, x.l), Infinity);
        if (pos && (pos.d > 0 ? b.l <= pos.sl : b.h >= pos.sl)) pos = null; // the rule's own view of the stop (the engine handles the real one on 1-minute bid/ask)
        if (last && (last > 0 ? b.c < ll10 : b.c > hh10)) { pos = null; last = 0; out = { flat: true }; }
        else if (!pos && n > 220 && adx != null && adx > 22) { const d = b.c > hh20 && b.c > e ? 1 : b.c < ll20 && b.c < e ? -1 : 0;
          if (d) { const sl = b.c - d * 2 * atr; pos = { d, sl }; last = d; out = { side: d > 0 ? 'buy' : 'sell', sl, tp: d > 0 ? b.c * 10 : b.c * 0.1, reverse: true, riskScale: rs }; } } }
      bars.push(b); if (bars.length > 40) bars.shift(); return out || {}; };
    return { id, name, tf, seed(rows) { for (const b of rows) take(b); }, state: () => ({ n, pos, last, atr, adx, ema: e }),
      onBar(b) { if (sym !== 'BTCUSD' && sym !== 'ETHUSD') return null; const o = take(b); return o && (o.side || o.flat) ? o : null; } };
  };
}
// Long-or-flat versions (research batch 11, dlf.js): the same two rules, but a short signal means cash instead of a short position.
const lfOf = (base, id, name) => (sym) => { const st = base(sym), o = st.onBar; return { ...st, id, name, onBar(b) { const g = o.call(st, b); return g && g.side === 'sell' ? { flat: true } : g; } }; };
const ALL = { trend, london, meanrev, scalp, trendfix, tsmom60: tsmom(60), tsmom120: tsmom(120), trend15: trendTf(15, 'trend15', 'Trend breakout 15m (gold)'), trend30: trendTf(30, 'trend30', 'Trend breakout 30m (gold)'), trend5: trendScaled(5, 12, 'trend5', 'Trend breakout 5m, hour-scaled (gold)'),
  xpierce60: patPaper('xpierce60', 'piercing60', 'Piercing / dark cloud 60m (gold, TEST)'), xsoldiers15: patPaper('xsoldiers15', 'soldiers15', 'Three soldiers / crows 15m (gold, TEST)'), xdouble60: patPaper('xdouble60', 'doubletb60', 'Double top / bottom 60m (gold, TEST)'), xrandom60: patPaper('xrandom60', 'rnd60_2', 'Random entries 60m (gold, CONTROL)'), xovl: ovPaper('xovl', 'Overnight long 50/100 pips (gold, TEST)'), dtrend60: dtrend(60), ddonch55: ddonch(),
  dtrend60lf: lfOf(dtrend(60), 'dtrend60lf', 'Daily trend 60d, long-or-flat (BTC/ETH, TEST)'), ddonch55lf: lfOf(ddonch(), 'ddonch55lf', 'Daily Donchian 55/20, long-or-flat (BTC/ETH, TEST)'), dbtc4h: dbtc4h(),
  // Same rule on 1-hour bars (research batch 14): about 0.8 trades a day, mean +0.14R, t 2.2 - BELOW the pass bar (2.8). On paper only because the owner wants a faster test; 0.25% risk per trade (backtest drawdown 49R).
  dbtc1h: dbtc4h(60, 'dbtc1h', 'BTC+ETH 1h Donchian 20/10 + ADX (TEST, below the bar)', 0.25),
  jarvis: () => ({ id: 'jarvis', name: 'JARVIS AI agent (gold, TEST)', tf: 60, onBar() { return null; } }) }; // signals come from jarvis.js through the server, not from candles here
const NOBT = ['dbtc1h', 'dbtc4h', 'dtrend60lf', 'ddonch55lf', 'tsmom60', 'tsmom120', 'trend15', 'trend30', 'trend5', 'xpierce60', 'xsoldiers15', 'xdouble60', 'xrandom60', 'xovl', 'dtrend60', 'ddonch55', 'jarvis']; // paper-only: left out of the 1-minute backtests (daily ones have their own research script; the gold trend variants were tested by tfxau.js)
const DAILY = ['tsmom60', 'tsmom120']; // paper only: validated by a separate daily research script, not by the 1-minute backtest
// 8) Research only: the London 4pm currency-fix pattern (documented in the literature: the dollar tends to rise into the fix and
// fall after it). Two legs, fixed before looking at any result: PRE = long USD from 15:30 to 15:58 London time; POST = short USD from
// 16:02 to 16:30. EURUSD, GBPUSD, USDJPY only. Stop 15 pips (never meant to hit), time exit decides. London clock, so DST is handled.
function fixleg(pre, startMin, id, name) {
  return (sym) => {
    const PIP = { EURUSD: 0.0001, GBPUSD: 0.0001, USDJPY: 0.01 }[sym];
    const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', minute: 'numeric', hour12: false });
    return {
      id: id || (pre ? 'fixpre' : 'fixpost'), name: name || (pre ? 'Fix: long USD into 4pm' : 'Fix: short USD after 4pm'), tf: 1,
      onBar(b) {
        if (!PIP) return null;
        const [h, m] = fmt.format(b.t).split(':').map(Number); const at = h * 60 + m; // bar that closes just before the fill
        const usdLong = pre; // PRE: long USD; POST: short USD
        const buy = sym === 'USDJPY' ? usdLong : !usdLong; // USDJPY: buying = long USD; EURUSD/GBPUSD: selling = long USD
        if (startMin != null) { if (at === startMin - 1) return { side: buy ? 'buy' : 'sell', sl: buy ? b.c - 15 * PIP : b.c + 15 * PIP, tp: buy ? b.c + 100 * PIP : b.c - 100 * PIP, maxBars: 28 }; return null; }
        if (pre && at === 15 * 60 + 29) return { side: buy ? 'buy' : 'sell', sl: buy ? b.c - 15 * PIP : b.c + 15 * PIP, tp: buy ? b.c + 100 * PIP : b.c - 100 * PIP, maxBars: 28 };
        if (!pre && at === 16 * 60 + 1) return { side: buy ? 'buy' : 'sell', sl: buy ? b.c - 15 * PIP : b.c + 15 * PIP, tp: buy ? b.c + 100 * PIP : b.c - 100 * PIP, maxBars: 28 };
        return null;
      },
    };
  };
}
const RESEARCH = { mom5: mom(5), mom15: mom(15), mom30: mom(30), fixpre: fixleg(true), fixpost: fixleg(false),
  // CONTROL for the fix test: the same long-USD 28-minute trade at other London times. If these also win, the fix result is just a USD uptrend in the sample.
  sweep5: smc('sweep', 5), sweep15: smc('sweep', 15), fvg5: smc('fvg', 5), fvg15: smc('fvg', 15), ob5: smc('ob', 5), ob15: smc('ob', 15),
  ctl10: fixleg(true, 10 * 60 + 30, 'ctl10', 'Control: long USD 10:30'), ctl13: fixleg(true, 13 * 60 + 30, 'ctl13', 'Control: long USD 13:30'), ctl19: fixleg(true, 19 * 60 + 30, 'ctl19', 'Control: long USD 19:30') };
// Strategies the paper engine runs. Only what survived the research stays; the rest are stopped (their history stays visible).
const RETIRED = []; // clean start 2026-12-11: the stopped gold accounts are no longer shown (their history is in data/state-archive-*.json)
const PAPER = ['dtrend60', 'ddonch55', 'dtrend60lf', 'ddonch55lf', 'dbtc4h', 'dbtc1h', 'jarvis']; // clean start 2026-12-11 (owner): only the backtest-validated BTC/ETH daily trend stays on paper (+ the dormant AI account). Earlier list: // gold only (the daily tsmom60/tsmom120 were taken out of paper on request; their code and research stay) // trend runs on gold only in paper (see PAPER_ONLY): it was the one 1-minute-engine strategy that held up on gold in the research tests

// 9) Research only: three Smart-Money-Concepts ideas turned into mechanical rules (numbers fixed before any result, no tuning).
// All on closed bars (mid prices), liquid hours only (07-17 UTC, crypto to 21), SL just beyond the zone/wick, TP = 2R, 48-bar time stop,
// skip when spread+commission would exceed 25% of the stop. "Swing" = 5-bar fractal (confirmed two bars later).
//  sweep: a bar wicks beyond the latest unused swing high/low but closes back inside, range >= 0.8 ATR -> trade the reversal.
//  fvg:   3-bar gap (bar i low above bar i-2 high, or mirror) made by a middle bar with body >= 1 ATR; trade the first return into the gap
//         within 20 bars (close back above the gap floor for longs), SL beyond the far edge of the gap.
//  ob:    displacement bar (body >= 1.5 ATR) that closes beyond the previous 10-bar high/low; the last opposite-colour bar before it
//         (within 5 bars) is the order block; trade the first return into it within 30 bars, SL beyond the block.
function smc(kind, tf) {
  return (sym) => {
    const atr = new ATR(14); const B = []; let n = 0; let cool = 0;
    const hiS = [], loS = []; const zones = [];
    const hrOK = (t) => { const h = new Date(t).getUTCHours(); return h >= 7 && h < (sym === 'BTCUSD' || sym === 'ETHUSD' ? 21 : 17); };
    const sig = (side, entry, sl, a) => {
      const d = Math.abs(entry - sl); if (!(d > 0.3 * a) || d > 4 * a) return null;
      return { side, sl, tp: side === 'buy' ? entry + 2 * d : entry - 2 * d, maxBars: 48 * tf, maxCostFrac: 0.25 };
    };
    return {
      id: kind + tf, name: `${{ sweep: 'Liquidity sweep', fvg: 'Fair value gap', ob: 'Order block' }[kind]} ${tf}m`, tf,
      onBar(b) {
        n++; const a = atr.push(b); B.push(b); if (B.length > 140) B.shift(); if (cool > 0) cool--;
        const L = B.length, i = L - 1;
        // swings (fractal at i-2)
        if (L >= 5) { const c = B[i - 2]; const nb = [B[i - 4], B[i - 3], B[i - 1], B[i]];
          if (nb.every((x) => c.h > x.h)) { hiS.push({ p: c.h, n: n - 2, used: false }); if (hiS.length > 8) hiS.shift(); }
          if (nb.every((x) => c.l < x.l)) { loS.push({ p: c.l, n: n - 2, used: false }); if (loS.length > 8) loS.shift(); } }
        if (!a || n < 40 || !hrOK(b.t)) return null;
        const body = Math.abs(b.c - b.o);
        if (kind === 'sweep') {
          if (cool > 0 || b.h - b.l < 0.8 * a) return null;
          const h = hiS.filter((x) => !x.used && n - x.n >= 5 && n - x.n <= 60 && b.h > x.p && b.c < x.p).sort((p, q) => p.p - q.p)[0];
          const l = loS.filter((x) => !x.used && n - x.n >= 5 && n - x.n <= 60 && b.l < x.p && b.c > x.p).sort((p, q) => q.p - p.p)[0];
          if (h && (!l || b.h - h.p >= l.p - b.l)) { h.used = true; cool = 6; return sig('sell', b.c, b.h + 0.1 * a, a); }
          if (l) { l.used = true; cool = 6; return sig('buy', b.c, b.l - 0.1 * a, a); }
          return null;
        }
        // create zones
        if (kind === 'fvg' && L >= 3) {
          const x = B[i - 2], m = B[i - 1];
          if (Math.abs(m.c - m.o) >= a) {
            if (b.l > x.h && m.c > m.o) zones.push({ side: 'buy', lo: x.h, hi: b.l, n });
            else if (b.h < x.l && m.c < m.o) zones.push({ side: 'sell', lo: b.h, hi: x.l, n });
          }
        }
        if (kind === 'ob' && L >= 12 && body >= 1.5 * a) {
          const prev = B.slice(i - 10, i); const hi = Math.max(...prev.map((x) => x.h)), lo = Math.min(...prev.map((x) => x.l));
          if (b.c > b.o && b.c > hi) { for (let k = i - 1; k >= Math.max(0, i - 5); k--) if (B[k].c < B[k].o) { zones.push({ side: 'buy', lo: B[k].l, hi: B[k].h, n }); break; } }
          else if (b.c < b.o && b.c < lo) { for (let k = i - 1; k >= Math.max(0, i - 5); k--) if (B[k].c > B[k].o) { zones.push({ side: 'sell', lo: B[k].l, hi: B[k].h, n }); break; } }
          if (zones.length && zones[zones.length - 1].n === n) zones[zones.length - 1].fresh = true;
        }
        if (zones.length > 8) zones.shift();
        const life = kind === 'fvg' ? 20 : 30;
        for (let z = zones.length - 1; z >= 0; z--) {
          const Z = zones[z]; if (Z.n === n) continue;
          if (n - Z.n > life || (Z.side === 'buy' ? b.c < Z.lo : b.c > Z.hi)) { zones.splice(z, 1); continue; }
          if (cool > 0) continue;
          const touched = Z.side === 'buy' ? b.l <= Z.hi && b.c > Z.lo : b.h >= Z.lo && b.c < Z.hi;
          if (!touched) continue;
          zones.splice(z, 1); cool = 6;
          return Z.side === 'buy' ? sig('buy', b.c, Z.lo - 0.1 * a, a) : sig('sell', b.c, Z.hi + 0.1 * a, a);
        }
        return null;
      },
    };
  };
}

const FIXSET = ['fixpre', 'fixpost', 'ctl10', 'ctl13', 'ctl19']; // run on the 24-month Dukascopy FX set (the older strategies already failed there / on Exness data)
const PAPER_ONLY = { xpierce60: ['XAUUSD'], xsoldiers15: ['XAUUSD'], xdouble60: ['XAUUSD'], xrandom60: ['XAUUSD'], xovl: ['XAUUSD'], dtrend60: ['BTCUSD', 'ETHUSD'], ddonch55: ['BTCUSD', 'ETHUSD'], dtrend60lf: ['BTCUSD', 'ETHUSD'], ddonch55lf: ['BTCUSD', 'ETHUSD'], dbtc4h: ['BTCUSD', 'ETHUSD'], dbtc1h: ['BTCUSD', 'ETHUSD'], jarvis: ['XAUUSD'] }; // symbols a paper strategy may trade; others stay out
module.exports = { RISKCFG, FIXSET, ALL, PAPER, RETIRED, PAPER_ONLY, ALLX: { ...ALL, ...RESEARCH }, DAILY, NOBT, BT: Object.fromEntries(Object.entries(ALL).filter(([k]) => !NOBT.includes(k))) };
