# TRON Operator Command Center — Phase 1 + Phase 2

Live glass-morphism dashboard for the ADI ecosystem, now with real Deriv OAuth
and a signal-driven auto-trader for Rise/Fall, Multipliers, and Vanilla Options.

## What's real right now

| Feature | Status |
|---|---|
| Live tick chart (Deriv public feed, no auth) | **Live** |
| TRON signal panel | **Live**, fed only by real `/webhook/tron` posts — shows "WAITING" otherwise |
| Real Deriv OAuth (PKCE, server-side token exchange) | **Live** — needs your own app_id, see below |
| Real order execution (manual Quick Trade + auto-trader) | **Live** once connected |
| Auto-trader: Rise/Fall, Multipliers, Vanilla Options | **Live**, off by default |

Nothing here invents a signal TRON didn't emit — that's a hard constraint from
`ADI_CONSTITUTION.md` and it's enforced structurally: the server only ever
broadcasts what actually lands on `/webhook/tron`, and the auto-trader only
ever acts on the signal *types* you explicitly check in its config.

## Before you connect a real account — register your own Deriv app

The shared `1089` app_id in `.env.example` only works for public tick data.
Real OAuth needs your own registration:

1. Log into Deriv → **Manage Applications** → create a new app.
2. Set the redirect URI to `https://<your-deployed-url>/auth/callback` — must
   match exactly, no trailing slash mismatch.
3. Put the resulting `client_id` and that redirect URI into `.env` as
   `DERIV_OAUTH_CLIENT_ID` / `DERIV_REDIRECT_URI`.
4. Generate a `SESSION_SECRET` (command is in `.env.example`).

## How the auto-trader is gated (read this before turning it on)

`server/autotrader.js` will **not** place a trade unless every one of these is true:
- `enabled` is on (default: off)
- a Deriv account is actually connected via OAuth
- if `mode` is `real`, you separately confirmed it by typing the exact phrase
  `I UNDERSTAND THIS TRADES REAL MONEY` into the "Switch to REAL money
  trading" button — a checkbox alone can't do this
- the incoming signal's `signal` field is in your checked allowlist
  (defaults to `CALL_CONTINUATION` / `PUT_CONTINUATION` only, matching what
  you said you want to automate first)
- `confidence` on the payload meets your threshold (default 70)
- the symbol hasn't already hit `maxConcurrentLegs` (default 2, matching your
  own notes on capping continuation legs)

Everything that gets skipped, executed, or errors is written to the trade log
and streamed live to the dashboard — nothing happens silently.

## Instrument mapping (what actually gets sent to Deriv)

- **Rise/Fall** → `CALL`/`PUT` contract, stake-basis, your configured
  duration/unit. This is your Phase-1 priority.
- **Multipliers** → `MULTUP`/`MULTDOWN`, your fixed-risk stake, configured
  multiplier, `stop_loss` set to your fixed risk (matches the "capped at
  stake" philosophy from `ADI_MASTERCLASS.md` §4A), `take_profit` derived
  from the signal's own `setup.rr` if TRON sent one.
- **Vanilla Options** → `VANILLALONGCALL`/`VANILLALONGPUT`, barrier taken
  from the signal's `setup.strike` if present. If TRON doesn't send a strike,
  this will fail validation rather than guess one — check the trade log.

## Wiring TRON's real alerts in

In TradingView, on your `Tron.txt` strategy/indicator, set an alert with:
- Webhook URL: `https://<your-deployed-url>/webhook/tron`
- Message: `{{strategy.order.alert_message}}` (or your existing JSON payload —
  the exact schema documented in `ADI_MASTERCLASS.md` Section 13)

The server stores the payload as-is and pushes it to every connected browser
over its own WebSocket. No reshaping, no invented fields.

## Deploy on Northflank

1. Push this folder to a GitHub repo (or a subfolder of `TronJarvis`).
2. In Northflank: **Create Service → Deployment → Build from Git → Dockerfile**.
   It will pick up the included `Dockerfile` automatically.
3. Set the port to `3000` (matches `EXPOSE 3000` / `PORT` env var).
4. Add env vars from `.env.example` (at minimum `DERIV_APP_ID`; register your
   own app_id at https://api.derivws.com instead of the shared `1089` once
   you leave pure demo/dev).
5. Deploy. Northflank gives you a public HTTPS URL — that's what you put in
   the TradingView webhook and, later, your Deriv OAuth redirect URI.

## Deploy on Replit (fallback / quick share)

1. Import this repo into Replit as a **Node.js** repl.
2. Replit auto-detects `npm start`. Set the same env vars in the Secrets tab.
3. Replit's assigned URL works the same way for the webhook.

## Before you flip the switch to `real` mode — a straight assessment

This is now capable of placing real orders automatically, unattended, based
on webhook signals. That's exactly what you asked for, and it's built and
tested against Deriv's current API. Three things worth doing before you
actually let it run on real capital, not because the code is unfinished but
because unattended real-money execution deserves them regardless of who
built it:

1. **Run it on `demo` for a real stretch first** — enough trades to see the
   auto-trader's gating (confidence threshold, max concurrent legs) behave
   the way you expect against live TRON continuation signals, not just the
   one synthetic payload I tested with.
2. **Double-check the Vanilla barrier behavior** — Deriv's `proposal` will
   reject a bad barrier rather than silently accept one, but you should see
   that rejection happen once in the trade log before trusting it unattended.
3. **Know your kill switch**: the `enabled` toggle stops new trades
   immediately; it does not close open positions. For that, use `sell` via
   Deriv's own app/API, or extend `/trade/execute` — that's intentionally
   left for you to wire to your own risk comfort rather than me guessing at
   an auto-close threshold on your behalf.

None of this blocks you from testing today — it's what I'd want flagged if
I were the operator, not a reason to wait.

## Local dev

```bash
npm install
cp .env.example .env
npm start
# open http://localhost:3000
```

## Notes

- One background image from the uploaded set (`bg-lock-in.png`, the Bugs
  Bunny / Daffy Duck "Lock In" image) was **excluded** from the rotating
  background — it's copyrighted Looney Tunes character art, not safe to ship
  in a commercial product. The other eight are in `public/assets/`.
- All copy on this dashboard avoids profit language per
  `ADI_CONSTITUTION.md` §5 (Non-Negotiable Principles).
