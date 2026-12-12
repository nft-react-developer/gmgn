# GMGN Monitor Bot

Monitoring bot for GMGN token activity/trending. It monitors Solana/Pump.fun by default, and also supports `gmgn-cli` chains like `robinhood`:

- Node.js
- TypeScript
- Telegram Bot API
- Native `fetch`
- No `axios`
- No `dotenv`: Node loads `.env` via `--env-file`

## Setup

Copy `.env.example` to `.env` and fill in the values:

```bash
cp .env.example .env
```

Required variables:

- `GMGN_API_KEY`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`

Optional variables:

- `GMGN_MARKET_SOURCE`
- `GMGN_CLI_COMMAND`
- `POLL_INTERVAL_MS`
- `COMMAND_POLL_INTERVAL_MS`
- `WATCHED_TOKEN_ADDRESSES`
- `WATCHED_CREATOR_WALLETS`
- `SOLANA_RPC_URL`
- `CREATOR_WATCH_STATE_PATH`
- `CREATOR_WATCH_INTERVAL_MS`
- `RETRY_MAX_ATTEMPTS`
- `RETRY_BASE_DELAY_MS`
- `RETRY_MAX_DELAY_MS`
- `GMGN_BASE_URL`
- `TELEGRAM_API_BASE_URL`
- `TRENDING_CHAIN`
- `TRENDING_CHAINS`
- `TRENDING_INTERVAL`
- `TRENDING_LIMIT`
- `TRENDING_PLATFORMS`
- `TRENDING_PLATFORMS_<CHAIN>`
- `TRENDING_ORDER_BY`
- `TRENDING_DIRECTION`
- `REQUIRE_LAUNCHPAD_MATCH`
- `REQUIRE_LAUNCHPAD_MATCH_<CHAIN>`
- `PUMPFUN_ADDRESS_SUFFIX_FALLBACK`
- `PUMPFUN_ADDRESS_SUFFIX`
- `MIN_VOLUME_USD`
- `MIN_SWAPS`
- `MIN_LIQUIDITY_USD`
- `MIN_PRICE_CHANGE_PERCENT`
- `MIN_HOT_LEVEL`
- `MIN_BUY_SELL_RATIO`
- `VOLUME_GROWTH_MULTIPLIER`
- `ALERT_COOLDOWN_MS`
- `ALERT_HISTORY_TTL_MS`
- `MIN_TRADER_SCORE`
- `MIN_HOLDER_COUNT`
- `MIN_MARKET_CAP_USD`
- `CONFIG_OVERRIDES_STORE_PATH`
- `MAX_TOP_10_HOLDER_RATE`
- `MIN_SMART_DEGEN_COUNT`
- `MIN_RENOWNED_COUNT`
- `MAX_RUG_RATIO`
- `MAX_BUNDLER_RATE`
- `MAX_INSIDER_RATE`

## Scripts

```bash
yarn install
yarn run check
yarn build
yarn dev
yarn smoke:telegram
yarn smoke:gmgn-trending
yarn smoke:userbot-login
yarn smoke:auto-buy
yarn smoke:creator-watch
yarn start
```

## Current state

The bot base is ready:

- loads configuration from `.env` at runtime;
- validates required variables without printing secrets;
- sends a startup notification to Telegram;
- queries trending with `gmgn-cli market trending` by default;
- fetches broad trending data from GMGN and applies filters locally so logs explain every drop;
- filters locally by configurable launchpad; defaults to `Pump.fun` only on `sol`;
- sends fast-growth alerts based on volume, swaps, hot level, momentum and acceleration.
- handles Telegram commands only from `TELEGRAM_CHAT_ID`; any other chat is ignored.

## Fast growth alert

Recommended initial configuration:

```env
# Supported: sol, bsc, base, eth, robinhood
TRENDING_CHAIN=sol
# Optional multi-chain mode. If set, it overrides TRENDING_CHAIN.
# TRENDING_CHAINS=sol,robinhood
# TRENDING_PLATFORMS_SOL=Pump.fun
# TRENDING_PLATFORMS_ROBINHOOD=pons
# REQUIRE_LAUNCHPAD_MATCH_SOL=true
# REQUIRE_LAUNCHPAD_MATCH_ROBINHOOD=true
GMGN_MARKET_SOURCE=cli
GMGN_CLI_COMMAND=./node_modules/.bin/gmgn-cli
TRENDING_INTERVAL=1m
TRENDING_LIMIT=50
TRENDING_PLATFORMS=Pump.fun
TRENDING_ORDER_BY=volume
TRENDING_DIRECTION=desc
COMMAND_POLL_INTERVAL_MS=5000
TOKEN_ANALYTICS_STORE_PATH=data/token-performance.json
DEFAULT_TRACK_HOURS=6
ALERT_HISTORY_TTL_MS=604800000
RETRY_MAX_ATTEMPTS=3
RETRY_BASE_DELAY_MS=500
RETRY_MAX_DELAY_MS=5000
REQUIRE_LAUNCHPAD_MATCH=true
PUMPFUN_ADDRESS_SUFFIX_FALLBACK=false
PUMPFUN_ADDRESS_SUFFIX=pump
MIN_VOLUME_USD=10000
MIN_SWAPS=20
MIN_LIQUIDITY_USD=10000
MIN_PRICE_CHANGE_PERCENT=8
MIN_HOT_LEVEL=1
MIN_BUY_SELL_RATIO=1.3
VOLUME_GROWTH_MULTIPLIER=2
ALERT_COOLDOWN_MS=600000
MIN_TRADER_SCORE=75
MIN_HOLDER_COUNT=50
MIN_MARKET_CAP_USD=0
MAX_TOP_10_HOLDER_RATE=0.35
MIN_SMART_DEGEN_COUNT=0
MIN_RENOWNED_COUNT=0
MAX_RUG_RATIO=0.3
MAX_BUNDLER_RATE=0.3
MAX_INSIDER_RATE=0.3
```

The strategy separates the trader score into momentum, liquidity, holders/risk and
manipulation. It looks for tokens with strong volume, real activity, price
momentum, buy pressure and acceleration versus the previous poll. It also applies
configurable risk filters for rug ratio, bundlers and insiders.

### Repeat alerts

The bot keeps a per-contract alert history in the analytics store
(`alertHistory` in `TOKEN_ANALYTICS_STORE_PATH`). If a contract alerts again
within the `ALERT_HISTORY_TTL_MS` window (default 7 days, `0` = never
expires), the alert arrives as `🚀 Fast growth alert (+1)` — or `+2`,
`+3`… up to `+5`; from the seventh alert on it shows `(+more)`. If more
time than the TTL passed without an alert for that contract, the counter
starts from zero. The counter is only incremented after Telegram confirms
the send.

Telegram and GMGN run in separate loops: `COMMAND_POLL_INTERVAL_MS` controls
command responsiveness and `POLL_INTERVAL_MS` controls market monitoring.
HTTP calls to GMGN and Telegram use retry with exponential backoff and jitter
for transient errors like 408, 429 and 5xx.

By default the bot uses the official `gmgn-cli market trending` source because
GMGN's current documentation exposes trending via CLI. If you need to test the
old endpoint, you can use `GMGN_MARKET_SOURCE=openapi`, but the recommended
mode is `cli`. The CLI is used as a local project dependency
(`./node_modules/.bin/gmgn-cli`), not as a global install.

## Market diagnostics logs

Each market poll prints logs to understand whether GMGN is returning tokens
and where they get filtered:

- `snapshot`: per-stage counts (`gmgn`, `launchpad_kept`, `watchlist_kept`,
  `scored`, `new`, `alerts`, `blocked`, `rejected`, `cooldown`) and includes
  `source=<cli|openapi>` and `server_filters=off` because the strong filters run
  locally;
- `raw GMGN sample`: raw tokens returned by GMGN;
- `launchpad dropped`: tokens dropped by platform;
- `watchlist dropped`: only appears if `WATCHED_TOKEN_ADDRESSES` is active;
- `new tokens after filters`: tokens first seen after filters;
- `blocked by manipulation`: tokens blocked by wash trading/rug/bundler/insiders;
- `rejected by thresholds`: tokens that missed volume/swaps/liquidity/score;
- `top scored candidates`: strongest candidates even when they did not alert.

`TRENDING_CHAIN` accepts `sol`, `bsc`, `base`, `eth` and `robinhood`. To monitor more than one chain in the same process, use `TRENDING_CHAINS` with per-chain overrides:

```env
TRENDING_CHAINS=sol,robinhood
TRENDING_PLATFORMS_SOL=Pump.fun
TRENDING_PLATFORMS_ROBINHOOD=pons
REQUIRE_LAUNCHPAD_MATCH_SOL=true
REQUIRE_LAUNCHPAD_MATCH_ROBINHOOD=true
```

GMGN returns Ponsfamily on Robinhood as `launchpad_platform=pons`, so the correct filter is `pons`, not `ponsfamily`.

`TRENDING_PLATFORMS` accepts more than one comma-separated launchpad. In multi-chain mode, launchpad settings are read per chain so `Pump.fun` is not accidentally applied to Robinhood; for example `TRENDING_PLATFORMS_ROBINHOOD=pons,noxa`:

```env
TRENDING_PLATFORMS=Pump.fun,letsbonk,moonshot_app
```

## Pump.fun validation

The strong validation uses the `launchpad_platform` returned by GMGN and compares it against
`TRENDING_PLATFORMS`. It is enabled by default for `sol` with `Pump.fun`; on other chains it stays disabled unless explicitly configured.

The `pump` contract suffix exists as an optional fallback:

```env
PUMPFUN_ADDRESS_SUFFIX_FALLBACK=true
```

It is not enabled by default because it is a heuristic, not strong proof.

## Telegram commands

The bot silently ignores any command whose `chat.id` does not exactly match
`TELEGRAM_CHAT_ID`.

Allowed commands:

- `/status`
- `/config`: shows a summary of the current alert filters that can be changed at
  runtime (`min_holders`, `min_mc`, `amount_sol`, `max_buys_day`, `max_mc` and
  `auto_buy`)
  with inline buttons below it ("Set min holders" / "Set min MC" /
  "Set max buys/day" / "Set max MC (buy)" / "Set buy amount" /
  "Turn auto buy ON|OFF" /
  "Fast-growth buy ON|OFF" / "Creator buy ON|OFF" /
  "Watched wallets (n)" / "Reset buys today (n/max)"): tap one,
  then reply with the new value (`/cancel` aborts; the "Watched wallets" flow
  instead asks for a Solana wallet address and adds it to the watched creator
  wallets, live and persisted). The text paths
  `/config set min_holders <n>` / `/config set min_mc <usd>` /
  `/config set amount_sol <sol, e.g. 0.5>` / `/config set max_buys_day <n>` /
  `/config set max_mc <usd>` /
  `/config auto_buy on|off` / `/config fast_growth_buy on|off` /
  `/config creator_buy on|off` / `/config reset_buys` also work. `max_mc` accepts
  compact amounts:
  `750k`, `750K`, `1M`, `1m`, `1.5M` or plain `500000`. Changes apply
  immediately (from the next poll) and persist in
  `data/config-overrides.json`, so they survive restarts. Setting a value to
  `0` disables the filter (`max_buys_day=0` blocks all buys, `max_mc=0` means
  no max). Values set here take precedence over `MIN_HOLDER_COUNT` /
  `MIN_MARKET_CAP_USD` / `AUTO_BUY_MAX_PER_DAY` / `AUTO_BUY_MAX_MC_USD` /
  `AUTO_BUY_ENABLED` / `AUTO_BUY_FAST_GROWTH_ENABLED` /
  `AUTO_BUY_CREATOR_ENABLED` from `.env`.
- `/analyze <token-address> [chain]`: queries GMGN for that token, computes the current score
  and explains whether it would have alerted or which filter blocked it.
- `/track <token-address> [hours] [chain]`: stores periodic token snapshots during
  the given window; defaults to `DEFAULT_TRACK_HOURS`.
- `/missed <token-address> [chain]`: manually marks a false negative and stores the analysis
  to review which filter left out an opportunity.
- `/label <token-address> good|bad|noise [chain]`: labels the token after reviewing it.
- `/review`: summarizes tracked tokens, false negatives, labels and most frequent
  rejection reasons. It also shows good/risky wallets learned
  from previously labeled alerts.

Learning data is stored in local JSON, by default in
`data/token-performance.json`. That directory is git-ignored because it holds
runtime data, not project configuration.

On startup, the bot registers these commands with Telegram `setMyCommands`, so
Telegram suggests them when typing `/`.

## Auto buy (Trojan bot)

⚠️ **This feature spends real SOL.** When `auto_buy` is on, the first alert of a
`sol` token makes the bot — acting as **your personal Telegram account** via
MTProto (`teleproto`), because bots cannot message other bots — send the token
address to the Trojan bot, wait for its summary, and click the
`<AUTO_BUY_AMOUNT_SOL> SOL` buy button (matched with or without the `Buy `
prefix, e.g. both `0.5 SOL` and `Buy 0.5 SOL` work). That click buys instantly
with your Trojan wallet; there is no further confirmation.

Safeguards:

- `AUTO_BUY_ENABLED=false` by default; toggle at runtime with
  `/config auto_buy on|off` (persisted in `data/config-overrides.json`).
- `AUTO_BUY_FAST_GROWTH_ENABLED=true` by default: whether fast-growth
  alerts trigger buys. Set it to `false` to buy **only** on creator wallet
  alerts (creator alerts are not affected by this flag). Both paths share
  the master switch and the daily counter. Toggle at runtime with
  `/config fast_growth_buy on|off`.
- `AUTO_BUY_CREATOR_ENABLED=true` by default: whether creator wallet
  alerts trigger buys. Set it to `false` to keep the `🎯 Creator wallet
  alert` messages but never buy them. Toggle at runtime with
  `/config creator_buy on|off`.
- `AUTO_BUY_MAX_PER_DAY=1` by default; the counter persists in
  `data/auto-buy-state.json` (UTC days), so restarts do not reset it. It can be
  reset manually for today with `/config reset_buys` or the
  "Reset buys today (n/max)" button in `/config` (single tap, no confirmation).
- Only first-time alerts trigger a buy (repeats `(+N)` never do), and only on
  the `sol` chain.
- The token's market cap must pass the range check: at or above `min_mc` (the
  same runtime filter used by alerts) and at or below `AUTO_BUY_MAX_MC_USD`
  (default **$700k**; `0` = no max). Skips are logged with the reason.
- Every outcome (`bought`, `limit_reached`, `failed`) is logged and reported to
  the alerts chat.

Setup:

1. Create an app at https://my.telegram.org and copy `TG_API_ID` / `TG_API_HASH`
   into `.env`.
2. Run `yarn build && yarn smoke:userbot-login` and follow the prompts (phone,
   code, 2FA if enabled). Paste the printed session string as `TG_USER_SESSION`
   in `.env`. **That string grants full access to your Telegram account: never
   commit it or share it.**
3. Optional dry check: `yarn smoke:auto-buy <token-address>` sends the address
   to the bot and prints the summary and detected buttons without clicking
   (add `--click` to actually press the buy button).
4. Set `AUTO_BUY_AMOUNT_SOL` (default `0.3`), `AUTO_BUY_BOT_USERNAME` (default
   `trojan`) and `AUTO_BUY_MAX_PER_DAY` as needed, then enable with
   `/config auto_buy on`.

## Creator wallet watch

Separately from the trending scan, the bot can watch a list of Solana wallets
(`WATCHED_CREATOR_WALLETS`, comma-separated) and alert the moment one of them
creates a pump.fun token. Detection runs on every market poll against
`SOLANA_RPC_URL` (a Helius/QuickNode/Alchemy endpoint; the public Solana RPC
rate-limits too much for this). The URL usually carries an API key in the
query string — treat it like a secret.

How it works:

- For each watched wallet it reads the newest signatures via
  `getSignaturesForAddress` and inspects new transactions for a pump.fun
  `create`/`createAndBuy` instruction signed by that wallet, extracting the
  new token mint.
- The watch list is manageable from Telegram: the **"Watched wallets"**
  button in `/config` shows the current wallets (truncated) and accepts a new
  address as your next message. Adds apply live (from the next poll), are
  validated as base58 addresses, deduplicated, and persist in
  `data/config-overrides.json` across restarts. `WATCHED_CREATOR_WALLETS` in
  `.env` remains the base list. The **"Remove wallet"** button lists them
  numbered and removes the one you pick; the removal also persists across
  restarts (even if the wallet is still in `.env`) via a deny-list in
  `data/config-overrides.json`.
- Detection is **window-based**: each poll scans the last ~25 minutes of
  signatures of each watched wallet (paged) and inspects up to 30
  not-yet-inspected transactions, so a launch is caught within its first
  minutes (target: within 10–20 minutes of creation) even when the wallet is
  a high-frequency bot. It matches both the classic parsed pump.fun
  `create`/`createAndBuy` instructions and newer launch flows whose pump
  instructions come back unparsed (raw fallback: wallet-signed tx touching
  the pump program that initializes a mint ending in `pump`).
- A creation raises a `🎯 Creator wallet alert` **directly** — it skips the
  fast-growth scoring entirely (a brand-new token has no volume yet). Alert
  dedup uses the same persisted `alertHistory` as regular alerts, so restarts
  do not re-alert (and therefore do not re-buy). Note there is **no silent
  baseline**: a creation from the last ~25 minutes alerts even right after
  startup or after adding the wallet.
- When `auto_buy` is on, the alert immediately triggers the same Trojan bot
  buy flow as regular alerts — **without** the min/max market cap range
  check, because a just-created token has a minimal market cap — while still
  respecting `AUTO_BUY_ENABLED` and `AUTO_BUY_MAX_PER_DAY`. The
  `fast_growth_buy` toggle (used to buy only on creator alerts) does not
  affect this path; this path has its own `creator_buy` toggle
  (`AUTO_BUY_CREATOR_ENABLED`, default on) that keeps the alerts but skips
  the buy when off.
- Best-effort enrichment: after detecting a creation the bot asks GMGN for
  the token profile (symbol/market cap) for the alert text. If GMGN does not
  know the token yet, the alert is still sent without it.

## Wallet confidence MVP

When a token is about to alert, the bot queries top holders on GMGN and
stores the wallets seen along with the alert. Later, when you label the token
with `/label <address> good|bad|noise`, those wallets start building local
reputation.

Alerts themselves stay minimal and no longer display the wallet confidence
summary; the data feeds `/review` and the confidence model instead. The local
wallet confidence levels are:

- `learning`: not enough known wallets yet;
- `LOW`, `MEDIUM`, `HIGH`: wallets previously seen on labeled tokens;
- `Known good` / `Known bad`: wallets known from past outcomes;
- `Risky`: wallets with signals like `bundler`, `dev`, `rat_trader`,
  `transfer_in` or `suspicious`.

Addresses in alerts and in `/analyze`, `/track`, `/missed` and
`/review` responses are sent as Telegram `code` entities so clients
can copy them quickly with a tap/click.
