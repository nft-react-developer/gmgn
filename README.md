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
  runtime (`min_holders` and `min_mc`) with two inline buttons below it
  ("Set min holders" / "Set min MC"): tap one, then reply with the new value
  (`/cancel` aborts). The text path `/config set min_holders <n>` /
  `/config set min_mc <usd>` also works. Changes apply immediately (from the
  next poll) and persist in `data/config-overrides.json`, so they survive
  restarts. Setting a value to `0` disables the filter. Values set here take
  precedence over `MIN_HOLDER_COUNT` / `MIN_MARKET_CAP_USD` from `.env`.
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
