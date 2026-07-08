// TRON Operator Command Center — server
// Phase 1: dashboard, live public ticks, real TRON webhook ingestion (never fabricated).
// Phase 2: real Deriv OAuth (server-side token exchange only, per Deriv's own
// guidance), a real authenticated trading socket, and a signal-driven
// auto-trader that only acts on signal types you explicitly allow.
//
// Single-operator design: this app assumes one trader (you) using it, so the
// Deriv access token and trading socket live in server memory rather than a
// per-browser-session store. Do not deploy this as a multi-user product
// without adding proper per-user session/token isolation.

const path = require('path');
const express = require('express');
const session = require('express-session');
const { WebSocketServer, WebSocket } = require('ws');
const deriv = require('./deriv');
const autotrader = require('./autotrader');
const { relayToTelegram } = require('./telegram');

const PORT = process.env.PORT || 3000;
const DERIV_APP_ID = process.env.DERIV_APP_ID || '1089';
const DERIV_PUBLIC_WS = `wss://ws.derivws.com/websockets/v3?app_id=${DERIV_APP_ID}`;
const DEFAULT_SYMBOLS = (process.env.DERIV_SYMBOLS || 'R_10,R_25,R_50,R_75,R_100,stpRNG').split(',');

const app = express();
app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || 'change-me-in-.env',
  resave: false,
  saveUninitialized: true,
  cookie: { httpOnly: true, sameSite: 'lax' },
}));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ============ WebSocket relay to browser dashboards ============
const server = app.listen(PORT, () => {
  console.log(`TRON Operator Command Center listening on :${PORT}`);
});
const wss = new WebSocketServer({ server, path: '/stream' });
const clients = new Set();
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === WebSocket.OPEN) c.send(data);
}
wss.on('connection', (ws) => {
  clients.add(ws);
  if (lastSignal) ws.send(JSON.stringify({ type: 'tron_signal', payload: lastSignal }));
  ws.send(JSON.stringify({ type: 'autotrader_config', payload: autotrader.state.config }));
  ws.on('close', () => clients.delete(ws));
});
autotrader.state.onEvent = (evt) => broadcast({ type: 'autotrader_event', payload: evt });

// ============ Real TRON signal ingestion ============
let lastSignal = null;
app.post('/webhook/tron', (req, res) => {
  lastSignal = { ...req.body, _received_at: Date.now() };
  broadcast({ type: 'tron_signal', payload: lastSignal });
  autotrader.evaluateSignal(lastSignal); // no-op internally unless enabled + gates pass
  relayToTelegram(lastSignal).catch(() => {}); // fire-and-forget — Telegram issues never block the pipeline
  res.json({ ok: true });
});
app.get('/api/last-signal', (req, res) => {
  res.json(lastSignal || { status: 'WAITING', note: 'No TRON webhook received yet.' });
});

// ============ Deriv OAuth (server-side token exchange, per Deriv's guidance) ============
const pendingPkce = new Map(); // state -> { codeVerifier, createdAt }

app.get('/auth/login', (req, res) => {
  if (!process.env.DERIV_OAUTH_CLIENT_ID || !process.env.DERIV_REDIRECT_URI) {
    return res.status(500).json({
      error: 'Missing DERIV_OAUTH_CLIENT_ID / DERIV_REDIRECT_URI',
      note: 'Register an app at your Deriv account (Manage Applications) and set these in .env before connecting a real account.',
    });
  }
  const pkce = deriv.generatePkce();
  pendingPkce.set(pkce.state, { codeVerifier: pkce.codeVerifier, createdAt: Date.now() });
  res.redirect(deriv.buildAuthUrl(pkce));
});

app.get('/auth/callback', async (req, res) => {
  const { code, state, error, error_description } = req.query;
  if (error) return res.status(400).send(`Deriv login failed: ${error} — ${error_description || ''}`);
  const pending = pendingPkce.get(state);
  if (!pending) return res.status(400).send('Unknown or expired state — restart the login flow.');
  pendingPkce.delete(state);

  try {
    const token = await deriv.exchangeCodeForToken(code, pending.codeVerifier);
    const accounts = await deriv.listAccounts(token.access_token);
    if (!accounts.length) return res.status(400).send('No Deriv Options accounts found on this login.');

    // Prefer the demo account by default — real mode is an explicit opt-in from the dashboard.
    const account = accounts.find(a => a.account_type === 'demo') || accounts[0];
    const otpUrl = await deriv.getOtpWsUrl(token.access_token, account.account_id);
    const tradingSocket = new deriv.TradingSocket(otpUrl);
    await tradingSocket.connect();
    autotrader.attachTradingSocket(tradingSocket, account);

    broadcast({ type: 'account_connected', payload: { account_id: account.account_id, account_type: account.account_type, currency: account.currency, balance: account.balance } });
    res.redirect('/?connected=1');
  } catch (err) {
    console.error('OAuth callback failed:', err);
    res.status(500).send(`Connection failed: ${err.message}`);
  }
});

app.get('/api/account', (req, res) => {
  if (!autotrader.state.account) return res.json({ connected: false });
  res.json({ connected: true, ...autotrader.state.account });
});

// ============ Auto-trader config & manual controls ============
app.get('/autotrader/config', (req, res) => res.json(autotrader.state.config));

app.post('/autotrader/config', (req, res) => {
  // realConfirmed can only be cleared here, never set — see /autotrader/confirm-real
  const patch = { ...req.body };
  delete patch.realConfirmed;
  const updated = autotrader.updateConfig(patch);
  broadcast({ type: 'autotrader_config', payload: updated });
  res.json(updated);
});

app.post('/autotrader/confirm-real', (req, res) => {
  const { confirmationText } = req.body;
  if (confirmationText !== 'I UNDERSTAND THIS TRADES REAL MONEY') {
    return res.status(400).json({ error: 'Confirmation text does not match. Real mode not enabled.' });
  }
  const updated = autotrader.updateConfig({ mode: 'real', realConfirmed: true });
  broadcast({ type: 'autotrader_config', payload: updated });
  res.json(updated);
});

app.post('/autotrader/revert-demo', (req, res) => {
  const updated = autotrader.updateConfig({ mode: 'demo', realConfirmed: false });
  broadcast({ type: 'autotrader_config', payload: updated });
  res.json(updated);
});

app.get('/api/trades', (req, res) => res.json(autotrader.state.tradeLog));

// Manual one-off trade from the Quick Trade panel (still gated by a connected account)
app.post('/trade/execute', async (req, res) => {
  if (!autotrader.state.tradingSocket || !autotrader.state.tradingSocket.connected) {
    return res.status(400).json({ error: 'No connected Deriv account. Use Connect Deriv Account first.' });
  }
  const { symbol, direction, instrument, stake, durationValue, durationUnit, multiplierValue, barrier } = req.body;
  try {
    let proposalRequest;
    if (instrument === 'multiplier') {
      proposalRequest = deriv.buildMultiplierProposal({ symbol, direction, stake, multiplier: multiplierValue });
    } else if (instrument === 'vanilla') {
      proposalRequest = deriv.buildVanillaProposal({ symbol, direction, stake, durationValue, durationUnit, barrier });
    } else {
      proposalRequest = deriv.buildRiseFallProposal({ symbol, direction, stake, durationValue, durationUnit });
    }
    const { buy } = await deriv.proposeAndBuy(autotrader.state.tradingSocket, proposalRequest);
    res.json({ ok: true, buy });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============ Server -> Deriv public tick upstream (unchanged from Phase 1) ============
function connectUpstream() {
  const upstream = new WebSocket(DERIV_PUBLIC_WS);
  upstream.on('open', () => {
    console.log('Connected to Deriv public tick stream');
    for (const symbol of DEFAULT_SYMBOLS) upstream.send(JSON.stringify({ ticks: symbol.trim(), subscribe: 1 }));
  });
  upstream.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.msg_type === 'tick' && msg.tick) broadcast({ type: 'tick', payload: msg.tick });
    else if (msg.error) console.error('Deriv upstream error:', msg.error.message);
  });
  upstream.on('close', () => { console.warn('Deriv upstream closed, reconnecting in 3s'); setTimeout(connectUpstream, 3000); });
  upstream.on('error', (err) => console.error('Deriv upstream error:', err.message));
}
connectUpstream();
