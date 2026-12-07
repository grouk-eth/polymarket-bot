// One engine for backtest and live paper: feed it 1-minute bid/ask bars, it runs every
// strategy on every symbol, sizes by risk, applies spread + commission, and books trades.
'use strict';
const { SYMBOLS } = require('./data');
const { ALL, ALLX } = require('./strategies'); // ALLX also holds research-only strategies (backtest only)

const COSTS = { // extra spread on top of the raw feed (price units) + commission per lot per side (USD)
  standard: { EURUSD: { spread: 0.00008, comm: 0 }, GBPUSD: { spread: 0.0001, comm: 0 }, USDJPY: { spread: 0.010, comm: 0 }, XAUUSD: { spread: 0.15, comm: 0 },
    BTCUSD: { pct: 0.0010, comm: 0 }, ETHUSD: { pct: 0.0012, comm: 0 } }, // crypto: assumed all-in spread as a fraction of price
  raw: { EURUSD: { spread: 0, comm: 3.5 }, GBPUSD: { spread: 0, comm: 3.5 }, USDJPY: { spread: 0, comm: 3.5 }, XAUUSD: { spread: 0, comm: 3.5 },
    BTCUSD: { pct: 0.0006, comm: 0 }, ETHUSD: { pct: 0.0008, comm: 0 } },
};

// 'stress' = standard with every spread doubled: a pass that only survives at standard costs is not trusted
COSTS.real = Object.fromEntries(Object.keys(COSTS.standard).map((k) => [k, { spread: 0, comm: 3.5 }])); // Exness data: the real bid/ask is already in the bars; Raw Spread account = $3.50 commission per lot per side ($7 round turn). Earlier runs used 0 here (too optimistic).
COSTS.stress = Object.fromEntries(Object.entries(COSTS.standard).map(([k, v]) => [k, { ...v, ...(v.spread != null ? { spread: v.spread * 2 } : {}), ...(v.pct != null ? { pct: v.pct * 2 } : {}) }]));

class Engine {
  constructor(opts = {}) {
    this.o = { balance: 10000, riskPct: 0.5, costs: 'standard', symbols: Object.keys(SYMBOLS), strategies: Object.keys(ALL), ...opts };
    this.acct = {}; this.trades = []; this.open = new Map(); this.st = {}; this.agg = {}; this.curve = {};
    for (const s of this.o.strategies) { this.acct[s] = this.o.balance; this.curve[s] = []; }
    for (const sym of this.o.symbols) for (const s of this.o.strategies) { this.st[sym + s] = ALLX[s](sym); }
    this.tfs = [...new Set(this.o.strategies.map((s) => ALLX[s]().tf))];
    this.onTrade = null; this.onSignal = null; this.onReject = null;
  }
  cost(sym) { return COSTS[this.o.costs][sym]; }
  usd(sym, priceDiff, lots, px) { // P&L in USD for a price move
    const v = priceDiff * lots * SYMBOLS[sym].contract;
    return sym.startsWith('USD') ? v / px : v;
  }
  // bar: {t, bo,bh,bl,bc, ao,ah,al,ac} at minute t (open time)
  bar(sym, b) {
    const c = this.cost(sym); const half = c.pct ? (b.bc + b.ac) / 2 * c.pct / 2 : c.spread / 2;
    // 1) manage open positions on this minute
    for (const s of this.o.strategies) {
      const k = sym + s; const p = this.open.get(k); if (!p) continue;
      if (p.pending) { // fill at this bar's open
        const px = p.side === 'buy' ? b.ao + half : b.bo - half;
        const dist = Math.abs(px - p.sl); if (!(dist > 0) || (p.side === 'buy' ? p.sl >= px || p.tp <= px : p.sl <= px || p.tp >= px)) { this.open.delete(k); if (this.onReject) this.onReject(p, 'bad_levels', b, px); continue; }
        const costPx = 2 * half + (c.comm ? 2 * c.comm / SYMBOLS[sym].contract * (sym.startsWith('USD') ? px : 1) : 0); // round-trip spread + commission in price units
        if (p.maxCostFrac && costPx > p.maxCostFrac * dist) { this.open.delete(k); if (this.onReject) this.onReject(p, 'cost_gate', b, px); continue; } // scalps only when costs are a small part of the stop
        const riskUsd = this.acct[s] * this.o.riskPct / 100 * (p.riskScale || 1);
        const perLot = Math.abs(this.usd(sym, dist, 1, px));
        const lots = Math.floor((riskUsd / perLot) * 100) / 100;
        if (lots < 0.01) { this.open.delete(k); if (this.onReject) this.onReject(p, 'lots_below_min', b, px); continue; }
        Object.assign(p, { pending: false, entry: px, lots, t: b.t, risk: lots * perLot, fee: c.comm * lots });
        this.acct[s] -= p.fee;
        if (this.onFill) this.onFill(p, k); // lets the paper desk save the FILLED position (entry, lots), not the pending copy from signal time
      }
      if (p.exitNext) { // trend flipped: leave at this bar's open, then enter the new direction
        this.close(k, s, sym, p, p.side === 'buy' ? b.bo - half : b.ao + half, 'flip', b.t);
        if (p.then) { this.open.set(k, { ...p.then, pending: true, sym, strategy: s }); if (this.onSignal) this.onSignal({ sym, strategy: s, ...p.then, t: b.t }); }
        continue;
      }
      const lo = p.side === 'buy' ? b.bl - half : b.al + half; const hi = p.side === 'buy' ? b.bh - half : b.ah + half;
      const open = p.side === 'buy' ? b.bo - half : b.ao + half; const close = p.side === 'buy' ? b.bc - half : b.ac + half;
      let exit = null, why = null;
      if (p.side === 'buy') {
        if (open <= p.sl) { exit = open; why = 'sl'; } else if (open >= p.tp) { exit = open; why = 'tp'; }
        else if (lo <= p.sl) { exit = p.sl; why = 'sl'; } else if (hi >= p.tp) { exit = p.tp; why = 'tp'; }
      } else {
        if (open >= p.sl) { exit = open; why = 'sl'; } else if (open <= p.tp) { exit = open; why = 'tp'; }
        else if (hi >= p.sl) { exit = p.sl; why = 'sl'; } else if (lo <= p.tp) { exit = p.tp; why = 'tp'; }
      }
      if (!exit && p.maxBars && b.t - p.t >= p.maxBars * 60000) { exit = close; why = 'time'; }
      if (exit != null) this.close(k, s, sym, p, exit, why, b.t);
    }
    // 2) aggregate into each timeframe once; on bar close, ask strategies for signals
    for (const tfMin of this.tfs) {
      const tf = tfMin * 60000; const start = b.t - (b.t % tf); const ak = sym + tfMin; let a = this.agg[ak];
      if (a && a.t !== start) { this.closedBar(sym, tfMin, a); a = null; }
      const m = { o: (b.bo + b.ao) / 2, h: (b.bh + b.ah) / 2, l: (b.bl + b.al) / 2, c: (b.bc + b.ac) / 2 };
      if (!a) this.agg[ak] = a = { t: start, ...m };
      else { a.h = Math.max(a.h, m.h); a.l = Math.min(a.l, m.l); a.c = m.c; }
      if (b.t + 60000 === start + tf) { this.closedBar(sym, tfMin, a); this.agg[ak] = null; }
    }
  }
  closedBar(sym, tf, a) {
    for (const s of this.o.strategies) {
      const strat = this.st[sym + s]; if (strat.tf !== tf) continue;
      if (this.o.only && this.o.only[s] && !this.o.only[s].includes(sym)) continue; // strategy restricted to some symbols (paper)
      const sig = strat.onBar(a); const k = sym + s;
      if (!sig) continue;
      const cur = this.open.get(k);
      if (sig.flat) { if (cur && !cur.pending && !cur.exitNext) { cur.exitNext = true; cur.then = null; } continue; } // go flat at the next open (trend rule says exit, no new position)
      if (cur) { if (sig.reverse && !cur.pending && !cur.exitNext && cur.side !== sig.side) { cur.exitNext = true; cur.then = sig; } continue; }
      this.open.set(k, { ...sig, pending: true, sym, strategy: s });
      if (this.onSignal) this.onSignal({ sym, strategy: s, ...sig, t: a.t + tf * 60000 });
    }
  }
  close(k, s, sym, p, exit, why, t) {
    const exitFee = this.cost(sym).comm * p.lots;
    const gross = this.usd(sym, p.side === 'buy' ? exit - p.entry : p.entry - exit, p.lots, exit);
    const pnl = gross - p.fee - exitFee; this.acct[s] += gross - exitFee; this.open.delete(k);
    const tr = { strategy: s, sym, side: p.side, entry: p.entry, exit, sl: p.sl, tp: p.tp, lots: p.lots, t0: p.t, t1: t, why, live: !!p.live, pnl, r: pnl / p.risk, bal: this.acct[s] };
    this.trades.push(tr); this.curve[s].push([t, this.acct[s]]);
    if (this.onTrade) this.onTrade(tr);
    return tr;
  }
}

function metrics(trades, start) {
  const n = trades.length; if (!n) return { trades: 0 };
  const wins = trades.filter((t) => t.pnl > 0); const gp = wins.reduce((a, t) => a + t.pnl, 0);
  const gl = -trades.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
  const rs = trades.map((t) => t.r); const mr = rs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mr) ** 2, 0) / (n - 1)) : 0;
  let peak = start, dd = 0, bal = start;
  for (const t of trades) { bal += t.pnl; peak = Math.max(peak, bal); dd = Math.max(dd, (peak - bal) / peak); }
  const net = gp - gl;
  return { trades: n, winRate: wins.length / n, pf: gl ? gp / gl : null, net, retPct: net / start * 100, maxDDPct: dd * 100, avgR: mr, tStat: sd ? mr / (sd / Math.sqrt(n)) : null };
}

module.exports = { Engine, metrics, COSTS };
