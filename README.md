# Trading Desk

`node server.js` starts the **forex desk** (default). The older Polymarket paper bot is in `polymarket/` and was retired after its paper results (run it with `BOT=polymarket node server.js`).

## Forex desk (`forex/`)

Three rule-based strategies on EURUSD, GBPUSD, USDJPY, XAUUSD, BTCUSD and ETHUSD:

| Strategy | Timeframe | Entry | Exit |
|---|---|---|---|
| Trend breakout | 1h | 20-bar high/low break in the direction of EMA50 vs EMA200 | SL 2×ATR, TP 4×ATR |
| London breakout | 15m | First break of the 00:00–07:00 UTC range, 07:00–10:00 UTC | SL at the other side of the range, TP 1.5R, flat by 16:00 UTC |
| Night mean-reversion | 15m | Close outside Bollinger(20,2) with RSI(14) <30 / >70, 21:00–06:00 UTC | SL 1.5×ATR, TP at the middle band, 2h time stop |

Costs: FX history from Dukascopy (bid side only; ask = bid + a typical raw spread) plus an extra Exness spread (Standard profile) or $3.50/lot/side commission (Raw Spread profile). Crypto history from Binance public data (Coinbase as fallback) with an assumed all-in spread of 0.10% (BTC) and 0.12% (ETH) of price. Stops are checked before targets inside a bar. The session rules (London range, night session) are FX concepts applied unchanged to crypto, which trades 24/7, so treat the crypto results for those two strategies as a test, not a design.

**Backtest.** Downloads 1-minute bid/ask history from Dukascopy into `forex/data/cache/` (resumable), then replays it. A strategy is marked **Pass** only if it has 30+ trades, profit factor above 1.1, t-stat above 2, and is profitable in both the first 60% and the last 40% of the period. Crypto and FX/gold are separate backtests (`backtest-crypto.json`, `backtest-fx.json`) that run side by side, so the fast crypto run is not held up by the throttled Dukascopy download. The first run (24 months) starts automatically.

**Live paper.** Runs the same engine on live 1-minute prices once a minute. Without an Exness key it uses Yahoo Finance (mid price plus an assumed spread; gold is the COMEX futures contract, not spot). With an Exness key it switches to Exness prices automatically. The Exness Trader API needs an "Exness platform" trading account; MT4/MT5 accounts do not appear to qualify. Set `PRICE_FEED=off` to disable the Yahoo feed.

**Live orders.** Off unless the server has `LIVE_TRADING=1` **and** a strategy's live toggle is switched on in Admin. Orders go out with SL and TP attached. Size is capped by "Live max lots", and new orders stop once the day's equity loss reaches "Live daily loss limit".

Server settings in `/etc/paperbot.env`:

```
ADMIN_TOKEN=...
EXN_API_KEY=...          # Exness API key
EXN_PRIVATE_KEY=...      # 128 hex chars or PKCS#8 PEM; never commit it
EXN_ACCOUNT_ID=...       # trading account number
EXN_GATEWAY=https://...  # gateway URL from Exness key management
LIVE_TRADING=0           # 1 allows real orders
```

---

# Polymarket paper bot (retired, `polymarket/`)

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
