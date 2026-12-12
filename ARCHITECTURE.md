# GMGN Monitor Architecture

This project is a small TypeScript service that polls GMGN trending tokens, filters launchpad tokens when configured, scores fast-growth candidates, and sends Telegram alerts. It defaults to Solana/Pump.fun and can monitor multiple GMGN-supported chains in one process, such as Solana plus Robinhood.

## Runtime flow

1. `src/main.ts` loads configuration and starts the monitor.
2. `src/monitor.ts` creates the GMGN client, Telegram notifier, command handler, and fast-growth detector.
3. The monitor loop:
   - polls Telegram commands in a dedicated command loop;
   - fetches GMGN trending rank data for each configured chain profile in a dedicated market loop;
   - validates the launchpad source when enabled;
   - optionally narrows results to watched addresses;
   - evaluates fast-growth signals;
   - sends Telegram alerts;
   - on first-time `sol` alerts, optionally auto-buys through the Trojan bot when `auto_buy` is enabled (gated by `AUTO_BUY_FAST_GROWTH_ENABLED`, default on);
   - checks watched creator wallets for new pump.fun token creations (when configured) and alerts + auto-buys them directly, without fast-growth scoring.

## Components

| Component | Responsibility |
|---|---|
| `src/config.ts` | Loads `.env`, validates required variables, and normalizes numeric, boolean, CSV, URL, enum settings, and multi-chain trending profiles. |
| `src/gmgn-client.ts` | Fetches trending data through the official `gmgn-cli market trending` source by default, with an OpenAPI fallback mode for diagnostics. It also normalizes token info/security data used by Telegram analysis commands. |
| `src/monitor.ts` | Coordinates Telegram polling, per-chain market polling, source filtering, watched-token filtering, and alert delivery. |
| `src/fast-growth-alert.ts` | Scores token momentum using volume, swaps, liquidity, price change, buy/sell pressure, rank improvement, and risk filters. |
| `src/telegram-notifier.ts` | Sends Telegram messages and fetches Telegram updates. |
| `src/telegram-command-handler.ts` | Handles `/status`, `/config`, `/analyze`, `/track`, `/missed`, `/label`, `/review`, and `/help`, restricted to `TELEGRAM_CHAT_ID`. |
| `src/auto-buyer.ts` | Userbot (teleproto/MTProto, personal account) that sends the alerted CA to the Trojan bot and clicks the configured fixed-amount inline button (e.g. `0.3`). Serialized interactions, daily limit, never throws. Disabled by default; toggle with `/config auto_buy on\|off`. |
| `src/auto-buy-state-store.ts` | Persists the UTC daily buy counter in `data/auto-buy-state.json` so restarts do not reset the `AUTO_BUY_MAX_PER_DAY` safety limit. |
| `src/creator-watch.ts` | Watches `WATCHED_CREATOR_WALLETS` on Solana via `SOLANA_RPC_URL`: each poll scans the last ~25 minutes of signatures per wallet (window model, 2026-12-11) and detects pump.fun creations — parsed `create`/`createAndBuy` plus a raw fallback for unparsed token-2022 launch flows — reporting the created mint. Never throws per wallet; caps work per poll. |
| `src/creator-watch-state-store.ts` | Persists the newest seen signature per watched wallet in `data/creator-watch-state.json` as a liveness signal (diagnostic only since 2026-12-11; detection uses a time window + in-memory processed set). |
| `src/token-performance-service.ts` | Runs manual token analysis, tracking, missed-opportunity capture, labels, and review summaries. |
| `src/token-performance-store.ts` | Persists runtime analytics to a local JSON file with serialized writes. |
| `src/retry.ts` | Provides shared retry/backoff behavior for transient HTTP and network failures. |
| `src/smoke-*.ts` | Manual smoke tests for Telegram, GMGN connectivity, userbot login, and the auto-buy flow. |

## Data sources and outputs

| Boundary | Direction | Details |
|---|---:|---|
| GMGN market source | Inbound | Default: local `./node_modules/.bin/gmgn-cli market trending --raw`. Optional diagnostic fallback: `GET /v1/market/rank`. Launchpad and risk filters run locally for observability. |
| GMGN token details | Inbound | `GET /v1/token/info` and `GET /v1/token/security` feed `/analyze`, `/track`, `/missed`, and tracked-token refreshes. |
| GMGN top holders | Inbound | The bot calls `GET /v1/market/token_top_holders` with `limit=100` only after a token passes the local fast-growth scan. Use it as alert enrichment; do not call it for every trending candidate. |
| Solana RPC | Inbound | Creator wallet watch: `getSignaturesForAddress` + `getTransaction` (`jsonParsed`) against `SOLANA_RPC_URL` to detect pump.fun creations by watched wallets. The URL carries the provider API key and is never logged. |
| Telegram Bot API | Outbound | Sends startup, status, and fast-growth alert messages. |
| Telegram MTProto (userbot) | Outbound/inbound | When `auto_buy` is on: sends the alerted CA to the Trojan bot from the operator's personal account and clicks the fixed-amount buy button (`teleproto`). Uses `TG_API_ID`/`TG_API_HASH`/`TG_USER_SESSION`. |
| Telegram Bot API | Inbound | Polls bot commands and ignores all chats except the configured chat ID. |
| Local analytics JSON | Inbound/outbound | Stores manual analyses, tracked snapshots, missed opportunities, and labels in `data/token-performance.json` by default. |
| `.env` | Inbound | Runtime configuration and secrets. Secrets are not printed by the app. |

## Polling and resilience

Telegram commands and GMGN market checks run in separate loops:

- `COMMAND_POLL_INTERVAL_MS` controls Telegram command responsiveness.
- `POLL_INTERVAL_MS` controls GMGN market polling; `CREATOR_WATCH_INTERVAL_MS` (default 2 min) controls the creator wallet check (one window-scan pass over `WATCHED_CREATOR_WALLETS` per tick) so RPC credit use does not scale with the market cadence.

GMGN and Telegram HTTP calls use retry with exponential backoff and jitter for transient failures:

- HTTP `408`;
- HTTP `429`;
- HTTP `5xx`;
- network-level `TypeError` failures from `fetch`.

## Market diagnostics

Each GMGN market poll writes console diagnostics so filter tuning is observable:

| Log | Purpose |
|---|---|
| `snapshot` | Counts tokens returned, kept by launchpad, kept by watchlist, scored, new, alerted, blocked, rejected, and cooling down. Includes `source=<cli\|openapi>` and `server_filters=off` because strong filters run locally. |
| `raw GMGN sample` | Shows the first raw tokens returned by GMGN before local filters. |
| `launchpad dropped` | Shows tokens removed by launchpad validation. |
| `watchlist dropped` | Shows tokens removed by manual watchlist filtering when enabled. |
| `new tokens after filters` | Shows tokens first seen by the scoring engine. |
| `blocked by manipulation` | Shows manipulation filter failures. |
| `rejected by thresholds` | Shows candidates that missed volume, swaps, liquidity, or minimum trader score. |
| `top scored candidates` | Shows the strongest candidates even when they do not alert. |

## Alert model

The detector requires base liquidity/activity thresholds before alerting:

- minimum volume;
- minimum swaps;
- minimum liquidity;
- score of at least `MIN_TRADER_SCORE`.

It then separates the trader score into four buckets:

| Bucket | Signals |
|---|---|
| Momentum | Hot level, price change, buy/sell pressure, volume acceleration, rank improvement. |
| Liquidity | Volume, swaps, and liquidity floor. |
| Holders/Risk | Holder count, top-10 concentration, smart degen count, renowned wallet count. |
| Manipulation | Wash trading, rug ratio, bundler rate, insider / rat trader rate. |

It blocks alerts when risk signals exceed configured maximums:

- wash trading;
- rug ratio;
- bundler rate;
- insider / rat trader rate.

## Holder enrichment and wallet registry

Before sending a high-confidence alert, the bot enriches that token with GMGN's top holders data and records wallet observations for later scoring.

| Decision | Spec |
|---|---|
| Data source | `GET /v1/market/token_top_holders` with `limit=100`, `order_by=amount_percentage`, and `direction=desc`. |
| Maximum page size | 100 wallets. |
| Timing | Fetch holders only for tokens that passed the local fast-growth scan and are about to alert. |
| Why not every token | The holders route is heavier than token info/security and should not be spammed across all trending candidates. |
| Useful fields | `address`, `account_address`, `addr_type`, `exchange`, `wallet_tag_v2`, `amount_cur`, `usd_value`, `amount_percentage`, `buy_volume_cur`, `sell_volume_cur`, `profit`, `unrealized_profit`, `realized_profit`, `transfer_in`, `is_new`, `is_suspicious`, `is_on_curve`, `tags`, and `maker_token_tags`. |
| Alert usage | Summarize local wallet confidence: known good wallets, known bad wallets, risky wallet flags, and top known wallets. |
| Learning loop | `/label <token> good|bad|noise` rebuilds wallet reputation from holder snapshots associated with labeled tokens. |
| Failure mode | Holder enrichment must be best-effort. If GMGN holders fails or rate-limits, send the original alert with a clear `holder enrichment unavailable` note rather than dropping the alert. |

## Current constraints

- Runtime state is in memory only. Restarting loses previous snapshots and cooldown history.
- There are no automated unit tests yet.
- GMGN response fields are typed defensively because the API can return numbers as strings.
- Source validation depends primarily on GMGN `launchpad_platform`; it defaults to Pump.fun matching only for `sol`, while non-Solana chains default to all platforms unless chain-specific env overrides enable it. The address suffix fallback is intentionally disabled by default because it is a heuristic.
- Wallet confidence starts in `learning` mode until enough previously labeled alerts exist.

## Improvement backlog

1. Add unit tests for config parsing, launchpad filtering, fast-growth scoring, and Telegram command authorization.
2. Persist snapshots and cooldowns to survive restarts.
3. Add structured logging with redaction for tokens, chat IDs, and API keys.
4. Add a paper-trading or watchlist review mode before any automated trading logic.
