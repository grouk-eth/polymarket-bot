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

const ALL = { trend, london, meanrev, scalp, trendfix, tsmom60: tsmom(60), tsmom120: tsmom(120) };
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
  ctl10: fixleg(true, 10 * 60 + 30, 'ctl10', 'Control: long USD 10:30'), ctl13: fixleg(true, 13 * 60 + 30, 'ctl13', 'Control: long USD 13:30'), ctl19: fixleg(true, 19 * 60 + 30, 'ctl19', 'Control: long USD 19:30') };
// Strategies the paper engine runs. Only what survived the research stays; the rest are stopped (their history stays visible).
const PAPER = ['tsmom60', 'tsmom120'];
const FIXSET = ['fixpre', 'fixpost', 'ctl10', 'ctl13', 'ctl19']; // run on the 24-month Dukascopy FX set (the older strategies already failed there / on Exness data)
module.exports = { FIXSET, ALL, PAPER, ALLX: { ...ALL, ...RESEARCH }, DAILY, BT: Object.fromEntries(Object.entries(ALL).filter(([k]) => !DAILY.includes(k))) };
