// TRON Operator Command Center — frontend
// Renders: (1) live Deriv public ticks via Lightweight Charts, (2) whatever TRON
// actually sent to /webhook/tron. Never fabricates a signal — if none arrived,
// the panel stays in WAITING state, per the Glassbox constitution.

(function bgStack() {
  const stack = document.getElementById('bgStack');
  for (let i = 0; i < 8; i++) {
    const div = document.createElement('div');
    div.className = 'layer';
    stack.appendChild(div);
  }
})();

let currentSymbol = document.getElementById('symbolSelect').value;
const seriesData = {}; // symbol -> array of {time, value}

const chartEl = document.getElementById('chart');
const chart = LightweightCharts.createChart(chartEl, {
  layout: { background: { color: 'transparent' }, textColor: '#8493a6', fontFamily: 'IBM Plex Mono, monospace' },
  grid: { vertLines: { color: 'rgba(79,209,232,0.06)' }, horzLines: { color: 'rgba(79,209,232,0.06)' } },
  rightPriceScale: { borderColor: 'rgba(79,209,232,0.14)' },
  timeScale: { borderColor: 'rgba(79,209,232,0.14)', timeVisible: true, secondsVisible: true },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
});
const lineSeries = chart.addLineSeries({ color: '#4fd1e8', lineWidth: 2 });

function resizeChart() {
  chart.applyOptions({ width: chartEl.clientWidth, height: chartEl.clientHeight });
}
window.addEventListener('resize', resizeChart);
resizeChart();

document.getElementById('symbolSelect').addEventListener('change', (e) => {
  currentSymbol = e.target.value;
  lineSeries.setData(seriesData[currentSymbol] || []);
});

// ---------- WebSocket to our own server (which relays Deriv + real TRON webhooks) ----------
const statusEl = document.getElementById('wsStatus');
function setStatus(text, dotClass) {
  statusEl.innerHTML = `<span class="dot ${dotClass}"></span>${text}`;
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/stream`);

  ws.onopen = () => setStatus('live', 'dot-bull');
  ws.onclose = () => { setStatus('reconnecting…', 'dot-amber'); setTimeout(connect, 2000); };
  ws.onerror = () => setStatus('connection error', 'dot-bear');

  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.type === 'tick') handleTick(msg.payload);
    if (msg.type === 'tron_signal') handleSignal(msg.payload);
    if (msg.type === 'account_connected') refreshAccountStatus();
    if (msg.type === 'autotrader_config') applyAutotraderConfigToUI(msg.payload);
    if (msg.type === 'autotrader_event') fetch('/api/trades').then(r => r.json()).then(renderTradeLog);
  };
}
connect();

function handleTick(tick) {
  const symbol = tick.symbol;
  const point = { time: Math.floor(tick.epoch), value: tick.quote };
  if (!seriesData[symbol]) seriesData[symbol] = [];
  seriesData[symbol].push(point);
  if (seriesData[symbol].length > 2000) seriesData[symbol].shift();

  if (symbol === currentSymbol) {
    lineSeries.update(point);
    document.getElementById('lastPrice').textContent = tick.quote;
  }
}

function handleSignal(sig) {
  const body = document.getElementById('signalBody');
  const bias = sig.bias || sig.signal || 'UNKNOWN';
  const biasColor = /CALL|BULL/i.test(bias) ? 'var(--bull)' : /PUT|BEAR/i.test(bias) ? 'var(--bear)' : 'var(--ink-dim)';

  body.innerHTML = `
    <div class="sig-bias" style="color:${biasColor}">${bias}</div>
    <div class="sig-conf">confidence ${sig.confidence ?? '—'}% · ${sig.symbol ?? ''} · ${sig.mode ?? ''}</div>
    <table class="sig-table">
      <tr><td>Signal</td><td>${sig.signal ?? '—'}</td></tr>
      <tr><td>Structure</td><td>${sig.core?.structure ?? '—'}</td></tr>
      <tr><td>VWAP</td><td>${sig.core?.vwap ?? '—'}</td></tr>
      <tr><td>RSI</td><td>${sig.core?.rsi ?? '—'}</td></tr>
      <tr><td>Strike</td><td>${sig.setup?.strike ?? '—'}</td></tr>
      <tr><td>SL</td><td>${sig.setup?.sl ?? '—'}</td></tr>
      <tr><td>TP1 / TP2 / TP3</td><td>${sig.setup?.tp1 ?? '—'} / ${sig.setup?.tp2 ?? '—'} / ${sig.setup?.tp3 ?? '—'}</td></tr>
      <tr><td>RR</td><td>${sig.setup?.rr ?? '—'}</td></tr>
    </table>
  `;

  if (sig.fractal) {
    for (const layer of ['h4', 'h1', 'm15', 'm5']) {
      const cell = document.querySelector(`.flip-cell[data-layer="${layer}"] .flip-val`);
      if (cell) {
        const val = sig.fractal[layer] || '—';
        cell.textContent = val;
        cell.style.color = /BULL/i.test(val) ? 'var(--bull)' : /BEAR/i.test(val) ? 'var(--bear)' : 'var(--ink-dim)';
      }
    }
    document.getElementById('flipQuality').textContent =
      `Alignment: ${sig.fractal.sync_layers ?? '—'}/4 — ${sig.fractal.quality ?? '—'}`;
  }
}

// ---------- Connect Deriv account (real OAuth, Phase 2) ----------
document.getElementById('btnConnect').addEventListener('click', () => {
  window.location.href = '/auth/login';
});

async function refreshAccountStatus() {
  const res = await fetch('/api/account');
  const data = await res.json();
  const pill = document.getElementById('accountPill');
  if (data.connected) {
    pill.innerHTML = `<span class="dot dot-bull"></span>${data.account_id} · ${data.account_type} · ${data.currency}`;
    document.getElementById('btnUp').disabled = false;
    document.getElementById('btnDown').disabled = false;
  } else {
    pill.innerHTML = `<span class="dot dot-amber"></span>no account connected`;
  }
}
refreshAccountStatus();

// ---------- Quick Trade (manual, still requires a connected account) ----------
async function manualTrade(direction) {
  const symbol = currentSymbol;
  const stake = Number(document.getElementById('stake').value);
  const duration = Number(document.getElementById('duration').value);
  const res = await fetch('/trade/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol, direction, instrument: 'rise_fall', stake, durationValue: duration, durationUnit: 'm' }),
  });
  const data = await res.json();
  if (!res.ok) alert(`Trade failed: ${data.error}`);
}
document.getElementById('btnUp').addEventListener('click', () => manualTrade('up'));
document.getElementById('btnDown').addEventListener('click', () => manualTrade('down'));

// ---------- Auto-trader panel ----------
const atEnabled = document.getElementById('atEnabled');
const atEnabledLabel = document.getElementById('atEnabledLabel');
atEnabled.addEventListener('change', () => {
  atEnabledLabel.textContent = atEnabled.checked ? 'ON' : 'OFF';
});

function collectAutotraderConfig() {
  return {
    enabled: atEnabled.checked,
    instrument: document.getElementById('atInstrument').value,
    fixedRiskUsd: Number(document.getElementById('atRisk').value),
    confidenceThreshold: Number(document.getElementById('atConfidence').value),
    maxConcurrentLegs: Number(document.getElementById('atMaxLegs').value),
    multiplierValue: Number(document.getElementById('atMultiplierValue').value),
    riseFallDurationValue: Number(document.getElementById('atRfDuration').value),
    riseFallDurationUnit: document.getElementById('atRfUnit').value,
    signalTypes: Array.from(document.querySelectorAll('.atSig:checked')).map(el => el.value),
  };
}

document.getElementById('atSaveConfig').addEventListener('click', async () => {
  const res = await fetch('/autotrader/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(collectAutotraderConfig()),
  });
  if (res.ok) {
    document.getElementById('atSaveConfig').textContent = 'Saved';
    setTimeout(() => { document.getElementById('atSaveConfig').textContent = 'Save Auto-Trader Settings'; }, 1500);
  }
});

document.getElementById('atGoReal').addEventListener('click', async () => {
  const phrase = prompt('This switches the auto-trader to REAL money. Type exactly:\nI UNDERSTAND THIS TRADES REAL MONEY');
  if (phrase === null) return;
  const res = await fetch('/autotrader/confirm-real', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmationText: phrase }),
  });
  const data = await res.json();
  if (!res.ok) { alert(data.error); return; }
  applyAutotraderConfigToUI(data);
});

document.getElementById('atGoDemo').addEventListener('click', async () => {
  const res = await fetch('/autotrader/revert-demo', { method: 'POST' });
  const data = await res.json();
  applyAutotraderConfigToUI(data);
});

function applyAutotraderConfigToUI(cfg) {
  const modePill = document.getElementById('modePill');
  const goReal = document.getElementById('atGoReal');
  const goDemo = document.getElementById('atGoDemo');
  if (cfg.mode === 'real' && cfg.realConfirmed) {
    modePill.textContent = 'REAL MONEY';
    modePill.style.color = 'var(--bear)';
    modePill.style.borderColor = 'rgba(255,93,108,0.4)';
    goReal.style.display = 'none';
    goDemo.style.display = 'inline-block';
  } else {
    modePill.textContent = 'DEMO MODE';
    modePill.style.color = 'var(--amber)';
    modePill.style.borderColor = 'rgba(232,182,79,0.3)';
    goReal.style.display = 'inline-block';
    goDemo.style.display = 'none';
  }
  atEnabled.checked = !!cfg.enabled;
  atEnabledLabel.textContent = cfg.enabled ? 'ON' : 'OFF';
}

function renderTradeLog(trades) {
  const el = document.getElementById('tradeLog');
  if (!trades.length) { el.innerHTML = '<div class="waiting-note" style="text-align:center;">No trades yet.</div>'; return; }
  el.innerHTML = trades.slice(0, 50).map(t => {
    const time = new Date(t.time).toLocaleTimeString();
    const cls = t.type === 'executed' ? 'tl-executed' : t.type === 'error' ? 'tl-error' : t.type === 'skipped' ? 'tl-skipped' : '';
    let detail;
    if (t.type === 'executed') detail = `${t.direction?.toUpperCase()} ${t.symbol} · $${t.stake} · ${t.instrument} · contract ${t.contract_id}`;
    else if (t.type === 'skipped') detail = `skipped ${t.signal ?? ''} ${t.symbol ?? ''} — ${t.reason}`;
    else if (t.type === 'error') detail = `error ${t.symbol ?? ''} — ${t.reason}`;
    else if (t.type === 'settlement') detail = `settled ${t.symbol} · contract ${t.contract_id} · profit ${t.profit}`;
    else detail = JSON.stringify(t);
    return `<div class="trade-log-row ${cls}"><span class="tl-main">${detail}</span><span>${time}</span></div>`;
  }).join('');
}
fetch('/api/trades').then(r => r.json()).then(renderTradeLog);
fetch('/autotrader/config').then(r => r.json()).then(applyAutotraderConfigToUI);
