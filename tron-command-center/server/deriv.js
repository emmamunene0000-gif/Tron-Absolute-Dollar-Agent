// Deriv API client — built directly against developers.deriv.com/llms.txt
// (fetched live, not from memory) to avoid guessing field names on something
// that places real orders.

const crypto = require('crypto');
const fetch = require('node-fetch');
const WebSocket = require('ws');

const APP_ID = process.env.DERIV_APP_ID || '1089';
const CLIENT_ID = process.env.DERIV_OAUTH_CLIENT_ID || '';
const REDIRECT_URI = process.env.DERIV_REDIRECT_URI || '';

const AUTH_URL = 'https://auth.deriv.com/oauth2/auth';
const TOKEN_URL = 'https://auth.deriv.com/oauth2/token';
const REST_BASE = 'https://api.derivws.com';

// ---------- PKCE ----------
function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generatePkce() {
  const codeVerifier = base64url(crypto.randomBytes(48));
  const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = crypto.randomBytes(16).toString('hex');
  return { codeVerifier, codeChallenge, state };
}

function buildAuthUrl({ codeChallenge, state }) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: 'trade',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${AUTH_URL}?${params.toString()}`;
}

async function exchangeCodeForToken(code, codeVerifier) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: CLIENT_ID,
    code,
    code_verifier: codeVerifier,
    redirect_uri: REDIRECT_URI,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Token exchange failed: ${JSON.stringify(data)}`);
  return data; // { access_token, expires_in, token_type }
}

// ---------- REST: accounts + OTP ----------
async function listAccounts(accessToken) {
  const res = await fetch(`${REST_BASE}/trading/v1/options/accounts`, {
    headers: { 'Deriv-App-ID': APP_ID, Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`listAccounts failed: ${JSON.stringify(data)}`);
  return data.data; // array of accounts
}

async function getOtpWsUrl(accessToken, accountId) {
  const res = await fetch(`${REST_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
    method: 'POST',
    headers: { 'Deriv-App-ID': APP_ID, Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`getOtpWsUrl failed: ${JSON.stringify(data)}`);
  return data.data.url; // wss://api.derivws.com/trading/v1/options/ws/{demo|real}?otp=...
}

// ---------- Authenticated trading WebSocket wrapper ----------
// One connection per operator session. Correlates requests <-> responses via req_id.
class TradingSocket {
  constructor(otpUrl) {
    this.otpUrl = otpUrl;
    this.ws = null;
    this.reqId = 0;
    this.pending = new Map();
    this.onContractUpdate = null; // set by caller
    this.connected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.otpUrl);
      this.ws.on('open', () => { this.connected = true; resolve(); });
      this.ws.on('error', (err) => { if (!this.connected) reject(err); });
      this.ws.on('close', () => { this.connected = false; });
      this.ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        if (msg.msg_type === 'proposal_open_contract' && this.onContractUpdate) {
          this.onContractUpdate(msg.proposal_open_contract);
        }
        if (msg.req_id && this.pending.has(msg.req_id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.req_id);
          this.pending.delete(msg.req_id);
          if (msg.error) rej(new Error(msg.error.message)); else res(msg);
        }
      });
    });
  }

  send(payload) {
    return new Promise((resolve, reject) => {
      const req_id = ++this.reqId;
      this.pending.set(req_id, { resolve, reject });
      this.ws.send(JSON.stringify({ ...payload, req_id }));
      setTimeout(() => {
        if (this.pending.has(req_id)) {
          this.pending.delete(req_id);
          reject(new Error('Deriv request timed out'));
        }
      }, 10000);
    });
  }

  close() { if (this.ws) this.ws.close(); }
}

// ---------- Contract builders ----------
// Rise/Fall (digital up/down). direction: 'up' | 'down'
function buildRiseFallProposal({ symbol, direction, stake, durationValue = 5, durationUnit = 't' }) {
  return {
    proposal: 1,
    amount: stake,
    basis: 'stake',
    contract_type: direction === 'up' ? 'CALL' : 'PUT',
    currency: 'USD',
    duration: durationValue,
    duration_unit: durationUnit,
    underlying_symbol: symbol,
  };
}

// Multipliers. direction: 'up' | 'down'. Optional SL/TP as dollar amounts (limit_order).
function buildMultiplierProposal({ symbol, direction, stake, multiplier, stopLoss, takeProfit }) {
  const proposal = {
    proposal: 1,
    amount: stake,
    basis: 'stake',
    contract_type: direction === 'up' ? 'MULTUP' : 'MULTDOWN',
    currency: 'USD',
    underlying_symbol: symbol,
    multiplier,
  };
  if (stopLoss || takeProfit) {
    proposal.limit_order = {};
    if (stopLoss) proposal.limit_order.stop_loss = stopLoss;
    if (takeProfit) proposal.limit_order.take_profit = takeProfit;
  }
  return proposal;
}

// Vanilla options. direction: 'up' | 'down'. barrier: absolute strike price string
// (Deriv expects a relative or absolute barrier depending on symbol — pass through
// what TRON's setup.strike gives us; if absent, caller should fetch a proposal
// without a barrier first to inspect valid defaults via validation_params).
function buildVanillaProposal({ symbol, direction, stake, durationValue = 15, durationUnit = 'm', barrier }) {
  const proposal = {
    proposal: 1,
    amount: stake,
    basis: 'stake',
    contract_type: direction === 'up' ? 'VANILLALONGCALL' : 'VANILLALONGPUT',
    currency: 'USD',
    duration: durationValue,
    duration_unit: durationUnit,
    underlying_symbol: symbol,
  };
  if (barrier !== undefined && barrier !== null) proposal.barrier = String(barrier);
  return proposal;
}

async function proposeAndBuy(tradingSocket, proposalRequest, maxPrice) {
  const proposalRes = await tradingSocket.send(proposalRequest);
  const proposal = proposalRes.proposal;
  const price = maxPrice ?? proposal.ask_price;
  const buyRes = await tradingSocket.send({ buy: proposal.id, price, subscribe: 1 });
  return { proposal, buy: buyRes.buy };
}

module.exports = {
  generatePkce,
  buildAuthUrl,
  exchangeCodeForToken,
  listAccounts,
  getOtpWsUrl,
  TradingSocket,
  buildRiseFallProposal,
  buildMultiplierProposal,
  buildVanillaProposal,
  proposeAndBuy,
};
