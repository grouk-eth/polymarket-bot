# Paper Scalp Desk

![Dashboard](docs/screenshot.png)

Paper-trading bot + live dashboard for Polymarket 5-minute crypto Up/Down markets (BTC, ETH, SOL, XRP).
**It never places real orders.** It answers one question: does this model have an edge after fees and latency?

## Run

Requires Node 22+ (no npm install needed).

```bash
node server.js
```

Open `http://localhost:8787`. The admin token is printed at startup and stored in `data/admin-token`
(or set `ADMIN_TOKEN=...`). Port via `PORT=...`.

For a real test it must run 24/7 for 2–4 weeks — use a small VPS with `pm2 start server.js` or a systemd service.
State (account, fills, calibration) is saved to `data/state.json` and survives restarts.

## Deploy on a VPS

**Easiest (no terminal):** create a Hetzner Ubuntu 24.04 server and paste `deploy/hetzner-setup.sh` into
"Cloud config" after setting `ADMIN_TOKEN` and `GITHUB_TOKEN` (fine-grained, this repo only, Contents: read-only).
It installs Node, Caddy (HTTPS on `<ip-with-dashes>.sslip.io`), a systemd service, a firewall, and a timer that pulls
new commits from `main` every 5 minutes. Setup log: `/var/log/paperbot-setup.log`.

**Manual:** the engine keeps websockets open and ticks every second, so it needs an always-on process.
Vercel and Supabase functions are short-lived and cannot host it. Any small Linux VM works (1 vCPU, 512 MB+).

```bash
# Ubuntu, as root
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs git
git clone https://github.com/grouk-eth/polymarket-bot && cd polymarket-bot
npm i -g pm2 && pm2 start server.js --name paperbot && pm2 save && pm2 startup
cat data/admin-token
```

Open port 8787 in the firewall, or put it behind Caddy/Nginx with HTTPS. Anyone with the URL can see the dashboard;
settings need the admin token.

## How it works

| Part | Source |
|---|---|
| Markets | Gamma API, slug `{asset}-updown-5m-{windowStartUnix}` |
| Order books | CLOB websocket `ws-subscriptions-clob.polymarket.com/ws/market` |
| Spot price | Coinbase websocket (proxy for Chainlink — see risks) |
| Settlement | Polymarket's own resolved `outcomePrices` (truth, not our feed) |

**Model.** Markets resolve on a 60 s TWAP (`twapLookbackSeconds`) at window end vs the 60 s TWAP at window start.
Fair P(up) = Φ((E[final TWAP] − ref) / sd), with sd from realised 1 s volatility (last 10 min), the TWAP averaging
effect, and an extra basis-noise term.

**Trading.** Edge per share = fair − ask − fee, fee = `0.05 × p × (1 − p)` per share (taker, read from the market's
`feeSchedule`). If edge ≥ `minEdge`, it waits `fillDelayMs` (simulated latency), re-checks, and fills by walking the
real ask book up to the price that still clears `minEdge`. Positions are held to resolution.

**Validation.** At T−60 s of every window it records the model's P(up) and the market mid. After resolution it computes
the Brier score of both. If the model's Brier is not lower than the market's, the model has no information edge,
whatever PnL says.

## Decision rule before real money

All of these, over at least 200 windows and 100 settled fills:

1. Brier(model) < Brier(market)
2. PnL t-stat > 2 after fees
3. Results hold with `fillDelayMs` ≥ 1000

If not met: do not trade real money.

## Known limits

- Spot is Coinbase, resolution is Chainlink. The basis is modelled as noise (`basisBps`), not measured.
- Fills assume you are the only taker for that liquidity; real fills will be worse.
- Reference price needs 60 s of spot data before window start; windows the bot joined late are skipped.
- Polymarket access and legality depend on your country — check before any real trading.
