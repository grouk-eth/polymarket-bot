// Live executor for the daily BTC/ETH trend strategies (long-or-flat versions only). OFF by default and DRY-RUN by default: in dry-run it only computes and shows what it WOULD do.
// Real orders need ALL of: env LIVE_TRADING=1, config.liveDry === false, config.live[strategy] === true, not killed, Exness connected.
// Design: the broker is the source of truth. Every pass compares the position the paper engine wants (side, size scaled to liveCapital) with the position found at the broker (tagged by comment fx-<strategy>)
// and only acts on a difference. A restart therefore cannot duplicate or lose a position. Size is fixed at entry (same as paper); there is no resizing.
// Guards: spread guard on new positions, daily loss limit and max drawdown (both kill + flatten), gross notional cap, min lot / step, disaster stop sent with every order, idempotent write calls.
'use strict';
const LIVE_STRATS = ['dtrend60lf', 'ddonch55lf'];
const TAG = (s) => 'fx-' + s;
const num = (v) => (v == null || v === '' ? null : Number(v));
function createLive({ S, save, log, getEx, getOpen, getPrice, getSpread, symbolMap, conditionsOf, contract, fmt, liveAllowed, now = () => Date.now() }) {
  const st = { lastPlan: null, lastRaw: null, lastErr: null, busy: false, dayKey: null, dayStartEq: null, lastSig: '' };
  const cfg = () => S.config;
  const enabled = () => LIVE_STRATS.filter((s) => cfg().live && cfg().live[s]);
  const bPositions = (snap) => (snap && snap.positions) || [];
  const sideOf = (p) => String(p.side || p.type || '').toLowerCase().includes('sell') ? 'sell' : 'buy';
  const volOf = (p) => num(p.volume ?? p.lots ?? p.size);
  async function flatten(ex, why) {
    const snap = await ex.snapshot(); let n = 0;
    for (const p of bPositions(snap)) if (String(p.comment || '').startsWith('fx-')) { await ex.closePosition(p.position_id); n++; }
    log('risk', `FLATTEN (${why}): ${n} live position(s) closed`); return n;
  }
  async function pass() {
    if (st.busy) return st.lastPlan; st.busy = true;
    try {
      const ex = getEx(); const c = cfg(); const dry = c.liveDry !== false; const armed = !!(liveAllowed && !dry && !c.killed);
      const on = (s) => dry || !!(c.live && c.live[s]); const strats = LIVE_STRATS.filter(on); // dry-run plans for every live-capable strategy; real orders only for the ones switched on
      const plan = { at: now(), dry, armed, liveAllowed: !!liveAllowed, killed: !!c.killed, capital: c.liveCapital, enabled: enabled(), rows: [], notes: [] };
      if (!ex) { plan.notes.push('Exness not connected'); st.lastPlan = plan; return plan; }
      const snap = await ex.snapshot(); const eq = num(snap.account_state && snap.account_state.equity); st.lastRaw = { accountState: snap.account_state, positions: bPositions(snap).slice(0, 3) };
      plan.equity = eq; const cap = Math.min(eq == null ? Infinity : eq, c.liveCapital); plan.sizedOn = cap;
      const dk = new Date(now()).toISOString().slice(0, 10); if (st.dayKey !== dk) { st.dayKey = dk; st.dayStartEq = eq; }
      if (eq != null && c.liveStartEquity == null && !dry) { c.liveStartEquity = eq; save(); }
      const ddFloor = (c.liveStartEquity != null ? c.liveStartEquity : c.liveCapital) * (1 - c.liveMaxDD); const dayLoss = st.dayStartEq != null && eq != null ? st.dayStartEq - eq : 0; plan.dayLoss = dayLoss; plan.ddFloor = ddFloor;
      if (armed && eq != null && (dayLoss >= c.liveDailyLossUsd || eq <= ddFloor)) { c.killed = true; save(); try { await flatten(ex, dayLoss >= c.liveDailyLossUsd ? 'daily loss limit' : 'max drawdown'); } catch (e) { log('error', 'flatten failed: ' + e.message); } plan.killed = true; plan.notes.push('limit hit: killed and flattened'); st.lastPlan = plan; return plan; }
      const open = getOpen().filter((p) => !p.pending && p.live && LIVE_STRATS.includes(p.strategy) && on(p.strategy));
      const bp = bPositions(snap).filter((p) => String(p.comment || '').startsWith('fx-'));
      let gross = 0; for (const p of bp) { const px = getPrice(String(p.instrument)) ; gross += Math.abs((volOf(p) || 0) * (px || num(p.open_price) || 0)); }
      for (const strat of strats) for (const sym of ['BTCUSD', 'ETHUSD']) {
        const want = open.find((p) => p.strategy === strat && p.sym === sym); const bsym = symbolMap[sym]; const have = bp.find((p) => p.comment === TAG(strat) && String(p.instrument) === String(bsym));
        const row = { strategy: strat, sym, want: want ? { side: want.side, paperLots: want.lots, sl: want.sl } : null, have: have ? { id: have.position_id, side: sideOf(have), volume: volOf(have) } : null, action: 'hold' };
        if (want && !have) row.action = 'open'; else if (!want && have) row.action = 'close'; else if (want && have && sideOf(have) !== want.side) row.action = 'flip';
        if (row.action === 'open' || row.action === 'flip') {
          const cond = await conditionsOf(bsym); const min = num(cond.volume_min) || 0.01, step = num(cond.volume_step) || 0.01;
          const lots = Math.floor((want.lots * (cap / c.paperBalance)) / step + 1e-9) * step; row.lots = +lots.toFixed(4); const px = getPrice(sym);
          if (!(lots >= min)) { row.action = 'skip'; row.note = `size ${lots.toFixed(4)} below min lot ${min}`; }
          else if (getSpread && getSpread(sym) != null && getSpread(sym) > (c.liveMaxSpreadFrac || 0.003)) { row.action = 'skip'; row.note = `spread ${(getSpread(sym) * 100).toFixed(2)}% above limit, waiting`; } // spread guard: no new position while the quote is abnormally wide; retried on the next pass
          else if (px && gross + lots * px > 1.5 * cap) { row.action = 'skip'; row.note = 'gross notional cap (150% of capital)'; }
          else if (px) gross += lots * px;
        }
        plan.rows.push(row);
      }
      plan.sig = JSON.stringify(plan.rows.map((r) => [r.strategy, r.sym, r.action, r.lots])); st.lastPlan = plan;
      const act = plan.rows.filter((r) => r.action !== 'hold');
      if (plan.sig !== st.lastSig) { st.lastSig = plan.sig; if (act.length) log('live', `${dry ? 'DRY-RUN plan' : 'PLAN'}: ` + act.map((r) => `${r.action} ${r.strategy} ${r.sym}${r.lots ? ' ' + r.lots + ' lots' : ''}${r.note ? ' (' + r.note + ')' : ''}`).join('; ')); }
      if (!armed) return plan;
      const dk2 = new Date(now()).toISOString().slice(0, 10); if (!S.liveOrders || S.liveOrders.day !== dk2) S.liveOrders = { day: dk2, n: 0 };
      for (const r of plan.rows) { // execute: close first, then open
        if (r.action !== 'hold' && r.action !== 'skip' && S.liveOrders.n >= (c.liveMaxOrdersPerDay || 8)) { log('risk', 'live order budget for today used up, nothing more is sent until tomorrow'); break; }
        if (c.killed) break;
        if (r.action === 'close' || r.action === 'flip') { try { S.liveOrders.n++; await ex.closePosition(r.have.id); log('live', `CLOSED ${r.sym} ${r.strategy} (position ${r.have.id})`); } catch (e) { log('error', `live close failed ${r.sym}: ${e.message}`); r.action = 'failed'; continue; } }
        if (r.action === 'open' || r.action === 'flip') { const bsym = symbolMap[r.sym]; const w = r.want;
          try { S.liveOrders.n++; const ack = await ex.openPosition({ sym: bsym, side: w.side, volume: r.lots.toFixed(2), sl: fmt(r.sym, w.sl), tp: null, comment: TAG(r.strategy) }); log('live', `ORDER ${w.side.toUpperCase()} ${bsym} ${r.lots} lots sent (op ${ack.operation_id}), disaster stop ${fmt(r.sym, w.sl)}`);
            for (let i = 0; i < 10; i++) { await new Promise((ok) => setTimeout(ok, st.fastPoll ? 0 : 1000)); const op = await ex.operation(ack.operation_id); if (op.status === 'pending') continue; if (op.status !== 'confirmed') log('error', `live order ${op.status}: ${op.error_message || ''}`); else { S.liveTrades.unshift({ t: now(), strategy: r.strategy, sym: bsym, side: w.side, lots: r.lots, op: ack.operation_id }); log('live', `FILLED ${bsym} ${w.side} ${r.lots}`); save();
              const after = await ex.snapshot(); if (!bPositions(after).some((p) => p.comment === TAG(r.strategy) && String(p.instrument) === String(bsym))) { c.killed = true; save(); log('risk', `order confirmed but no position with our tag (${TAG(r.strategy)}) found at the broker: live executor STOPPED so it cannot duplicate orders. Check Exness.`); } } break; } }
          catch (e) { log('error', `live order failed ${r.sym}: ${e.message}`); } }
      }
      return plan;
    } catch (e) { st.lastErr = e.message; log('error', 'live pass: ' + e.message); return null; } finally { st.busy = false; }
  }
  const status = () => ({ plan: st.lastPlan, raw: st.lastRaw, err: st.lastErr });
  return { pass, status, flatten: async () => { const ex = getEx(); if (!ex) throw new Error('Exness not connected'); return flatten(ex, 'manual'); }, st, LIVE_STRATS };
}
module.exports = { createLive, LIVE_STRATS };
