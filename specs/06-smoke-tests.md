---
module: smoke-tests
path: src/smoke-telegram.ts, src/smoke-gmgn-trending.ts, src/smoke-userbot-login.ts, src/smoke-auto-buy.ts, src/smoke-creator-watch.ts
updated: 2026-12-09
---

## Purpose

The two files are **manual smoke tests** of external-edge connectivity. They are not automated tests (no runner, no assertions): they are executable scripts that exercise the real I/O path (Telegram Bot API and the GMGN market source) with the same production classes the bot uses, to verify after a configuration or network change that:

1. `src/smoke-telegram.ts` — the Telegram credentials are valid and a message can be **sent** to the configured chat.
2. `src/smoke-gmgn-trending.ts` — the configured market source (`cli` or `openapi`) returns parseable trending tokens for the primary chain profile.

Their place in the validation strategy: the project **has no unit tests** (noted in `ARCHITECTURE.md:116` and backlog in `ARCHITECTURE.md:123`). These smokes are the only executable verification of the configuration + client + network wiring, and they are listed as "manual smoke tests" within the product scope (`PRODUCT.md:35`). They cover integration, not logic: the scoring (`fast-growth-alert.ts`), the launchpad filtering, and the monitor's polling are out of scope.

## Public API

Both files are **executable entrypoints**, not libraries: they export nothing. Their entire content is a module-level `main()` with error handling in `.catch`.

- `src/smoke-telegram.ts:4` — `async function main(): Promise<void>`. No parameters; reads everything from `loadConfig()`.
- `src/smoke-gmgn-trending.ts:4` — `async function main(): Promise<void>`. Same.

Relevant types that cross their signature (defined in other modules):

- `AppConfig` (`src/config.ts:15`) — returned by `loadConfig()` (`src/config.ts:71`), which also validates required variables and may throw `ConfigError` (`src/config.ts:64`).
- `TelegramNotifier.sendMessage(message: string | TelegramMessage): Promise<void>` (`src/telegram-notifier.ts:43`) — sends to the `chatId` set in the constructor; throws `HttpRequestError` or a network error after retries are exhausted.
- `GmgnClient.getTrendingRank(params: { chain; interval; limit; orderBy; direction }): Promise<TrendingToken[]>` (`src/gmgn-client.ts:132`) — dispatches to CLI or OpenAPI depending on `marketSource` (`src/gmgn-client.ts:139-143`).
- `TrendingToken` (`src/gmgn-client.ts:5`) — defensive `number | string` fields; the smokes only use `rank`, `symbol`, and `address` (the first two optional, with a print fallback).

## Internal behavior

### Common flow

1. `loadConfig()` with defaults (`process.env`), which in turn tries to load `.env` via `process.loadEnvFile` (`src/config.ts:138-148`) — redundant with `--env-file` but harmless.
2. Build the production client with the real config (including the `config.retry` policy).
3. A single I/O call.
4. Success print to stdout.
5. Global `.catch` handler (`src/smoke-telegram.ts:17-25`, `src/smoke-gmgn-trending.ts:29-37`): if the error is an `Error`, it prints only `error.message` (not the stack); otherwise, it prints `"Unknown fatal error"`. In both cases `process.exitCode = 1`. **It does not use `process.exit(1)`**: the exit code materializes when the event loop drains (the client's retries with backoff have already finished, so there is no practical risk of it being overwritten).

### smoke-telegram

- Instantiates `TelegramNotifier` with `botToken`, `chatId`, `apiBaseUrl`, and `retry` from config (`src/smoke-telegram.ts:6-11`).
- Sends the literal text `"GMGN monitor Telegram smoke test OK."` with `sendMessage` (`src/smoke-telegram.ts:13`), which sets `disable_web_page_preview: true` (`src/telegram-notifier.ts:88`).
- Success = the message appears in the configured chat and `Telegram smoke test sent.` is printed.

### smoke-gmgn-trending

- Instantiates `GmgnClient` with `apiKey`, `baseUrl`, `retry`, `marketSource`, and `cliCommand` (`src/smoke-gmgn-trending.ts:6-12`).
- Calls `getTrendingRank` with the **primary** trending profile (`config.trending`, which is `profiles[0]` extended, `src/config.ts:113-116`): `chain`, `interval`, `orderBy`, `direction` are passed as-is; `limit` is **clamped to `Math.min(config.trending.limit, 5)`** (`src/smoke-gmgn-trending.ts:17`) — a deliberate design decision to avoid punishing API quotas in a manual test.
- Prints `GMGN trending smoke OK. Tokens returned: N` and then one line per token: `rank symbol address`, with `?? "-"` and `?? "UNKNOWN"` for the optional fields (`src/smoke-gmgn-trending.ts:24-26`).

### smoke-userbot-login (2026-11-27)

- Requires `TG_API_ID`/`TG_API_HASH` in `.env` (fails fast otherwise; `TG_USER_SESSION` is **not** needed — this smoke exists to generate it).
- Interactive: `readline` prompts for phone number, the code Telegram sends, and the 2FA password if the account has one (`client.start({ phoneNumber, phoneCode, password, onError })` over an empty `StringSession`).
- On success prints the string session (`client.session.save()`) with an explicit "keep it secret" warning; the operator pastes it as `TG_USER_SESSION`. Disconnects in a `finally`.
- Real side effect: creates a new authorized session on the operator's Telegram account (visible in Settings → Devices).

### smoke-auto-buy (2026-11-27, updated 2026-12-11 for the new Trojan UI)

- Usage: `yarn smoke:auto-buy <token-address> [--click]` (argv parsed manually; the yarn script forwards extra args after `--`).
- Requires the full auto-buy env (`TG_API_ID`, `TG_API_HASH`, `TG_USER_SESSION`) via `getMissingAutoBuyKeys`; connects with the same `StringSession` + `LogLevel.WARN` setup as `AutoBuyer`.
- Sends the address to `AUTO_BUY_BOT_USERNAME`, polls for the summary with buttons (2s interval, `AUTO_BUY_RESPONSE_TIMEOUT_MS` timeout), prints the summary text and all detected button labels, and reports whether `findAmountButton` (imported from `auto-buyer.ts`, so the smoke tests the production matcher) finds the `AUTO_BUY_AMOUNT_SOL` button.
- **Does not click by default**: without `--click` it stops after reporting; with `--click` it presses the button — a REAL buy with the Trojan wallet. It bypasses the `AUTO_BUY_MAX_PER_DAY` counter on purpose (manual tool); the monitor path still enforces it.

### smoke-creator-watch (2026-12-09)

- Usage: `yarn smoke:creator-watch`. Requires `WATCHED_CREATOR_WALLETS` (non-empty) and `SOLANA_RPC_URL`; fails fast otherwise.
- Instantiates `CreatorWalletWatcher` with the production config and runs a single `checkAllWallets()` pass.
- **Read-only against the real Solana RPC**: no Telegram alerts, no buys. It prints one line per detected creation (`wallet`, `token`, `signature`, `blockTime`) or `No new token creations detected.`.
- **It advances the baseline state**: the first run per wallet stores the newest signature in `CREATOR_WATCH_STATE_PATH` (see spec 08), so running it before starting the monitor is the intended way to baseline new wallets without alerting on history.

### Non-obvious design decisions

- **They reuse production classes** (`TelegramNotifier`, `GmgnClient`), not mocks or custom clients: a failing smoke means the bot would also fail with that config.
- **`limit` clamped to 5**: even if `TRENDING_LIMIT=100`, the smoke requests 5. Reduces cost/quotas; in `cli` mode it also speeds up the `gmgn-cli` spawn.
- **Double `.env` loading**: the yarn script already passes `--env-file=.env` (`package.json:12-13`) and `loadConfig` calls `loadEnvFile(".env")` again (`src/config.ts:140`). It is idempotent; it causes no conflict.
- **Note:** the GMGN smoke **does not distinguish success with 0 tokens** from success with data — it prints `Tokens returned: 0` and exits 0. The response-shape warning (`response_shape=...`) only occurs in `openapi` mode (`src/gmgn-client.ts:207-209`); in `cli` mode an empty result is silent. Verifying that the printed count is > 0 is left to human judgment.

## Dependencies and integration

| Who invokes it | How | Data that crosses |
|---|---|---|
| Operator / manual CI | `yarn smoke:telegram` → `node --env-file=.env dist/smoke-telegram.js` (`package.json:13`) | Full `.env`; POST to `TELEGRAM_API_BASE_URL/bot<token>/sendMessage` |
| Operator / manual CI | `yarn smoke:gmgn-trending` → `node --env-file=.env dist/smoke-gmgn-trending.js` (`package.json:12`) | Full `.env`; spawn of `gmgn-cli market trending --raw ...` or GET to `GMGN_BASE_URL/v1/market/rank` |

- They call: `loadConfig` (`src/config.ts:71`), `TelegramNotifier` (`src/telegram-notifier.ts:35`), `GmgnClient` (`src/gmgn-client.ts:89`).
- **Nothing imports them**: they are not a dependency of `main.ts` or the monitor. They are leaves of the graph.
- They require a **previous `yarn build`** (`package.json:9`): the scripts point to `dist/`, they do not use `tsx`. Running a smoke without compiling executes a stale `dist/` (note: there is no guard that detects this).
- They inherit the backoff + jitter retry from `src/retry.ts` (408/429/5xx and network `TypeError`, per `ARCHITECTURE.md:51-56`), so a transient failure may take `RETRY_MAX_ATTEMPTS` rounds before being reported.

## Related configuration

Consumes everything `loadConfig` validates/normalizes (see `src/config.ts:87-135`); the variables that actually affect the smoke outcome:

- Required (`src/config.ts:159`): `GMGN_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` — **all three are required for both smokes**, even though the GMGN smoke does not use Telegram, because `loadConfig` fails as a whole with `ConfigError` if any of them is missing.
- Telegram: `TELEGRAM_API_BASE_URL` (default `https://api.telegram.org`), and `RETRY_MAX_ATTEMPTS` / `RETRY_BASE_DELAY_MS` / `RETRY_MAX_DELAY_MS`.
- GMGN: `GMGN_MARKET_SOURCE` (`cli` default / `openapi`), `GMGN_CLI_COMMAND` (default `./node_modules/.bin/gmgn-cli`), `GMGN_BASE_URL` (default `https://openapi.gmgn.ai`).
- Trending (primary profile = first element of `TRENDING_CHAINS`, default `sol`): `TRENDING_CHAIN`/`TRENDING_CHAINS`, `TRENDING_INTERVAL` (default `1m`), `TRENDING_LIMIT` (default 50, clamped to 5 in the smoke), `TRENDING_ORDER_BY` (default `volume`), `TRENDING_DIRECTION` (default `desc`).
- Not used: any `fastGrowth`, `monitor`, or `analytics` variable (they are loaded and validated anyway via `loadConfig`, but have no effect).

## Edge cases and known risks

- **Exit 0 with 0 tokens in `cli` mode**: a GMGN that responds with a well-formed structure but no tokens passes the smoke. Only `openapi` mode emits the shape warning (`src/gmgn-client.ts:207-209`). Known ambiguity: you have to look at the printed count.
- **Stale `dist/`**: the scripts execute compiled JS; editing `src/` without `yarn build` runs old code without warning.
- **Silent retries**: a "slow" smoke is not necessarily a failure; it may be in retry backoff before printing the error.
- **Real side effect**: the Telegram smoke leaves a visible message in the production chat every time it runs (it is not idempotent and does not deduplicate).
- **Primary profile only**: with `TRENDING_CHAINS=sol,robinhood` only `sol` is verified; a misconfigured secondary chain (e.g., missing `TRENDING_PLATFORMS_ROBINHOOD=pons`) is not detected.
- **No field validation**: tokens with missing `symbol`/`rank` are printed with fallback and the smoke stays green; it does not detect partial degradation of the GMGN schema (`TrendingToken` is defensive on purpose, `src/gmgn-client.ts:5-35`).
- **Coupling to secrets**: by requiring all 3 required variables, no smoke can run in an environment without full credentials even if it only needs one edge.
