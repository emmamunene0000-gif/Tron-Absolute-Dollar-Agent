// Telegram relay — takes the exact JSON TRON sent to /webhook/tron and
// formats ONE clean line + emoji for the public/War Room channel. This is
// the only place Telegram wording lives now, so iterating on tone/format
// is a server edit, not a TradingView republish. The JSON itself (not this
// formatted text) is what the dashboard and auto-trader act on — this
// module only ever reads it, never feeds decisions back from it.

const fetch = require('node-fetch');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

// Small, quiet emoji set — mode-aware, direction-aware. No drama.
const SIGNAL_EMOJI = {
  CALL_ENTRY: '🎯', PUT_ENTRY: '🎯',
  CALL_CONTINUATION: '🧠', PUT_CONTINUATION: '🧠',
  TRAIL_FLIP_CALL: '🔄', TRAIL_FLIP_PUT: '🔄',
  MTF_FLIP_CALL: '⚡', MTF_FLIP_PUT: '⚡',
  H4_FLIP_CALL: '👑', H4_FLIP_PUT: '👑',
  SNIPER_CALL: '🔫', SNIPER_PUT: '🔫',
  CALL_ZONE_BREAK: '🧱', PUT_ZONE_BREAK: '🧱',
  BULL_REGIME_SHIFT: '⚠️', BEAR_REGIME_SHIFT: '⚠️',
  BULL_BOS: '💥', BEAR_BOS: '💥',
};

function directionWord(payload) {
  const { mode, bias } = payload;
  const up = bias === 'CALL';
  if (mode === 'rise_fall') return up ? 'RISE' : 'FALL';
  if (mode === 'multiplier') return up ? 'LONG' : 'SHORT';
  return bias; // vanilla stays CALL/PUT
}

function formatOneLiner(payload) {
  // Continuation signals are your personal auto-trader focus — these are
  // literally called "smart" signals internally (newSmartBull/newSmartBear
  // in the RSI engine), so "Smart🧠" is the actual mechanism name, not
  // just a label. Kept deliberately minimal: no confidence/quality dump,
  // just direction. Everything else keeps the fuller one-liner since
  // those aren't the auto-trader's current focus.
  if (payload.signal === 'CALL_CONTINUATION' || payload.signal === 'PUT_CONTINUATION') {
    const dir = directionWord(payload);
    return `Smart🧠 ${dir} — ${payload.symbol}`;
  }
  const emoji = SIGNAL_EMOJI[payload.signal] || '📡';
  const dir = directionWord(payload);
  const conf = payload.confidence != null ? `${payload.confidence}%` : '—';
  const gate = payload.fib_gate?.overridden ? ' (Fib overridden)' : payload.fib_gate?.blocking ? ' (Fib blocking)' : '';
  return `${emoji} <b>${payload.signal}</b> — ${dir} ${payload.symbol} · ${conf} conf · ${payload.fractal?.quality || ''}${gate}`;
}

async function relayToTelegram(payload) {
  if (!BOT_TOKEN || !CHAT_ID) {
    return { skipped: true, reason: 'TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set' };
  }
  const text = formatOneLiner(payload);
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'HTML' }),
    });
    const data = await res.json();
    if (!data.ok) return { skipped: false, error: data.description };
    return { skipped: false, sent: true };
  } catch (err) {
    return { skipped: false, error: err.message };
  }
}

module.exports = { relayToTelegram, formatOneLiner };
