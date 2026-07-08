// Auto-trader — reacts to real TRON webhook signals only. Never invents a
// signal, never trades on a signal type it wasn't told to. Off by default.
// Real-money mode requires an explicit, separate confirmation step beyond
// just "enabled" — see /autotrader/confirm-real in server/index.js.

const deriv = require('./deriv');

const state = {
  config: {
    enabled: false,
    mode: 'demo',            // 'demo' | 'real'
    realConfirmed: false,    // must be explicitly set via /autotrader/confirm-real
    instrument: 'rise_fall', // 'rise_fall' | 'multiplier' | 'vanilla'
    signalTypes: ['CALL_CONTINUATION', 'PUT_CONTINUATION'],
    confidenceThreshold: 70,
    fixedRiskUsd: 10,
    multiplierValue: 2,
    riseFallDurationValue: 5,
    riseFallDurationUnit: 't',
    vanillaDurationValue: 15,
    vanillaDurationUnit: 'm',
    maxConcurrentLegs: 2,
    symbolAllowlist: [], // empty = allow all symbols TRON sends
  },
  activeLegs: new Map(), // symbol -> count
  tradeLog: [],          // most recent first, capped
  tradingSocket: null,   // set by server/index.js once OAuth + OTP succeed
  account: null,         // { account_id, currency, account_type }
};

function log(entry) {
  state.tradeLog.unshift({ time: Date.now(), ...entry });
  if (state.tradeLog.length > 200) state.tradeLog.pop();
}

function updateConfig(patch) {
  Object.assign(state.config, patch);
  return state.config;
}

function attachTradingSocket(tradingSocket, account) {
  state.tradingSocket = tradingSocket;
  state.account = account;
  tradingSocket.onContractUpdate = (contract) => {
    if (contract.is_sold || contract.is_expired) {
      const sym = contract.underlying;
      if (sym && state.activeLegs.get(sym) > 0) {
        state.activeLegs.set(sym, state.activeLegs.get(sym) - 1);
      }
      log({
        type: 'settlement',
        symbol: sym,
        contract_id: contract.contract_id,
        profit: contract.profit,
        status: contract.status,
      });
      if (state.onEvent) state.onEvent({ kind: 'settlement', contract });
    }
  };
}

function gatesPass(signal) {
  const c = state.config;
  if (!c.enabled) return { ok: false, reason: 'auto-trader disabled' };
  if (!state.tradingSocket || !state.tradingSocket.connected) return { ok: false, reason: 'no connected Deriv account' };
  if (c.mode === 'real' && !c.realConfirmed) return { ok: false, reason: 'real mode not explicitly confirmed' };
  if (!c.signalTypes.includes(signal.signal)) return { ok: false, reason: `signal type ${signal.signal} not in autotrader allowlist` };
  if (typeof signal.confidence === 'number' && signal.confidence < c.confidenceThreshold) {
    return { ok: false, reason: `confidence ${signal.confidence} below threshold ${c.confidenceThreshold}` };
  }
  if (c.symbolAllowlist.length && !c.symbolAllowlist.includes(signal.symbol)) {
    return { ok: false, reason: `symbol ${signal.symbol} not in allowlist` };
  }
  const legs = state.activeLegs.get(signal.symbol) || 0;
  if (legs >= c.maxConcurrentLegs) {
    return { ok: false, reason: `max concurrent legs (${c.maxConcurrentLegs}) reached for ${signal.symbol}` };
  }
  return { ok: true };
}

async function evaluateSignal(signal) {
  const gate = gatesPass(signal);
  if (!gate.ok) {
    log({ type: 'skipped', signal: signal.signal, symbol: signal.symbol, reason: gate.reason });
    if (state.onEvent) state.onEvent({ kind: 'skipped', reason: gate.reason, signal });
    return;
  }

  const c = state.config;
  const direction = /CALL/i.test(signal.signal) ? 'up' : 'down';

  let proposalRequest;
  if (c.instrument === 'rise_fall') {
    proposalRequest = deriv.buildRiseFallProposal({
      symbol: signal.symbol,
      direction,
      stake: c.fixedRiskUsd,
      durationValue: c.riseFallDurationValue,
      durationUnit: c.riseFallDurationUnit,
    });
  } else if (c.instrument === 'multiplier') {
    proposalRequest = deriv.buildMultiplierProposal({
      symbol: signal.symbol,
      direction,
      stake: c.fixedRiskUsd,
      multiplier: c.multiplierValue,
      stopLoss: c.fixedRiskUsd, // capped-loss = your fixed dollar risk, matches ADI position sizing philosophy
      takeProfit: signal.setup?.rr ? c.fixedRiskUsd * signal.setup.rr : undefined,
    });
  } else if (c.instrument === 'vanilla') {
    proposalRequest = deriv.buildVanillaProposal({
      symbol: signal.symbol,
      direction,
      stake: c.fixedRiskUsd,
      durationValue: c.vanillaDurationValue,
      durationUnit: c.vanillaDurationUnit,
      barrier: signal.setup?.strike,
    });
  } else {
    log({ type: 'error', reason: `unknown instrument ${c.instrument}` });
    return;
  }

  try {
    const { proposal, buy } = await deriv.proposeAndBuy(state.tradingSocket, proposalRequest);
    state.activeLegs.set(signal.symbol, (state.activeLegs.get(signal.symbol) || 0) + 1);
    log({
      type: 'executed',
      mode: c.mode,
      instrument: c.instrument,
      symbol: signal.symbol,
      direction,
      stake: c.fixedRiskUsd,
      contract_id: buy.contract_id,
      buy_price: buy.buy_price,
      payout: buy.payout,
      triggering_signal: signal.signal,
      confidence: signal.confidence,
    });
    if (state.onEvent) state.onEvent({ kind: 'executed', buy, signal });
  } catch (err) {
    log({ type: 'error', reason: err.message, symbol: signal.symbol, signal: signal.signal });
    if (state.onEvent) state.onEvent({ kind: 'error', reason: err.message, signal });
  }
}

module.exports = { state, updateConfig, attachTradingSocket, evaluateSignal };
