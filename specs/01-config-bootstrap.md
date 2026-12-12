---
module: config-bootstrap
path: src/config.ts, src/config-overrides.ts, src/retry.ts, src/main.ts, src/node-shims.d.ts, src/types/runtime.d.ts
updated: 2026-12-09
---

# Spec 01 — Configuration, bootstrap, and retry utilities

## Purpose

These modules form the bot's bootstrap and support layer:

- `src/config.ts` loads and validates configuration from environment variables (`.env` via `process.loadEnvFile`, no `dotenv`), normalizes numeric/boolean/CSV/URL/enum values, and builds the **multi-chain trending profiles**.
- `src/config-overrides.ts` persists runtime overrides of fast-growth filters (set via the Telegram `/config` command) in a JSON file and applies them over the env-loaded config at startup. **Change 2026-11-27.**
- `src/retry.ts` provides `withRetry`, the retry primitive with exponential backoff + jitter used by the HTTP clients (GMGN and Telegram).
- `src/main.ts` is the entrypoint: loads config, starts the monitor, and normalizes fatal errors to exit code 1.
- `src/node-shims.d.ts` and `src/types/runtime.d.ts` are minimal ambient type declarations that replace `@types/node` (the project does not have it as a dependency, see `package.json`).

Everything else in the system (`monitor.ts`, `gmgn-client.ts`, `telegram-notifier.ts`, `fast-growth-alert.ts`, `telegram-command-handler.ts`, `token-performance-service.ts`) consumes the `AppConfig` object and/or `withRetry`; none of this touches the network by itself.

## Public API

### `src/config.ts`

| Export | Type | Signature / shape |
|---|---|---|
| `TrendingChain` | type | `"sol" \| "bsc" \| "base" \| "eth" \| "robinhood"` (`src/config.ts:1`) |
| `TrendingProfile` | type | `{ chain, interval: "1m"\|"5m"\|"1h"\|"6h"\|"24h", limit, launchpadPlatforms: string[], orderBy: string, direction: "asc"\|"desc", requireLaunchpadMatch, addressSuffixFallback, fallbackAddressSuffix }` (`src/config.ts:3-13`) |
| `AppConfig` | type | Full structure, see table below (`src/config.ts:15-62`) |
| `ConfigError` | class | `constructor(readonly missingKeys: string[])`; `message = "Missing required environment variables: <keys>"` (`src/config.ts:64-69`) |
| `loadConfig` | function | `loadConfig(env: Record<string, string \| undefined> = process.env): AppConfig` (`src/config.ts:71`) |
| `isTrendingChain` | function | `(value: string) => value is TrendingChain` (`src/config.ts:163`) |

`AppConfig` structure with defaults (definition in `src/config.ts:15-62`, values in `src/config.ts:87-135`):

| Branch | Key | Default | Parser |
|---|---|---|---|
| `gmgn` | `apiKey` | — (required) | raw |
| `gmgn` | `baseUrl` | `https://openapi.gmgn.ai` | `readUrl` |
| `gmgn` | `marketSource` | `"cli"` | enum `cli\|openapi` |
| `gmgn` | `cliCommand` | `./node_modules/.bin/gmgn-cli` | trim, fallback if blank |
| `telegram` | `botToken`, `chatId` | — (required) | raw |
| `telegram` | `apiBaseUrl` | `https://api.telegram.org` | `readUrl` |
| `monitor` | `pollIntervalMs` | `30000` | positive integer |
| `monitor` | `commandPollIntervalMs` | `5000` | positive integer |
| `monitor` | `watchedTokenAddresses` | `[]` | CSV |
| `creatorWatch` | `wallets` | `[]` | CSV; `WATCHED_CREATOR_WALLETS` (2026-12-09). Empty = feature disabled (see spec 08). |
| `creatorWatch` | `rpcUrl` | `undefined` | `readOptionalHttpUrl`; `SOLANA_RPC_URL`. Full URL kept (API key in query string); never echoed. Required when `wallets` is non-empty. |
| `creatorWatch` | `statePath` | `data/creator-watch-state.json` | trim, fallback if blank; `CREATOR_WATCH_STATE_PATH` |
| `creatorWatch` | `pollIntervalMs` | `120000` | `readPositiveInteger`; `CREATOR_WATCH_INTERVAL_MS` (2026-12-11) — creator-watch cadence, decoupled from `POLL_INTERVAL_MS` |
| `analytics` | `storePath` | `data/token-performance.json` | trim, fallback if blank |
| `analytics` | `defaultTrackHours` | `6` | positive integer |
| `analytics` | `alertHistoryTtlMs` | `604800000` (7 days) | integer 0..MAX_SAFE_INTEGER; `ALERT_HISTORY_TTL_MS`. `0` disables expiration-based reset (the repeated-alert counter never expires). Change 2026-10-05. |
| `configOverrides` | `storePath` | `data/config-overrides.json` | trim, fallback if blank; `CONFIG_OVERRIDES_STORE_PATH`. Change 2026-11-27. |
| `retry` | `maxAttempts` | `3` (range 1–10) | `readIntegerInRange` |
| `retry` | `baseDelayMs` | `500` (range 0–60000) | `readIntegerInRange` |
| `retry` | `maxDelayMs` | `5000` (range 0–300000) | `readIntegerInRange` |
| `trending` | (spread of the first `TrendingProfile`) + `profiles: TrendingProfile[]` | primary profile = first chain | see "Multi-chain profiles" |
| `fastGrowth` | `minVolumeUsd` | `10000` | `readNonNegativeNumber` |
| `fastGrowth` | `minSwaps` | `20` (integer ≥ 0) | range |
| `fastGrowth` | `minLiquidityUsd` | `10000` | non-negative |
| `fastGrowth` | `minPriceChangePercent` | `8` | `readNumber` (accepts negatives) |
| `fastGrowth` | `minHotLevel` | `1` | non-negative |
| `fastGrowth` | `minBuySellRatio` | `1.3` | non-negative |
| `fastGrowth` | `volumeGrowthMultiplier` | `2` | non-negative |
| `fastGrowth` | `alertCooldownMs` | `600000` (integer ≥ 0) | range |
| `fastGrowth` | `minTraderScore` | `75` | non-negative |
| `fastGrowth` | `minHolderCount` | `50` (integer ≥ 0) | range |
| `fastGrowth` | `minMarketCapUsd` | `0` (0 = filter disabled) | non-negative; `MIN_MARKET_CAP_USD`. Change 2026-11-27. |
| `fastGrowth` | `maxTop10HolderRate` | `0.35` | non-negative |
| `fastGrowth` | `minSmartDegenCount` | `0` (integer ≥ 0) | range |
| `fastGrowth` | `minRenownedCount` | `0` (integer ≥ 0) | range |
| `fastGrowth` | `maxRugRatio` | `0.3` | non-negative |
| `fastGrowth` | `maxBundlerRate` | `0.3` | non-negative |
| `fastGrowth` | `maxInsiderRate` | `0.3` | non-negative |
| `autoBuy` | `enabled` | `false` | `readBoolean`; `AUTO_BUY_ENABLED`. Overridable via `/config auto_buy` (see spec 07). Change 2026-11-27. |
| `autoBuy` | `fastGrowthEnabled` | `true` | `readBoolean`; `AUTO_BUY_FAST_GROWTH_ENABLED` (2026-12-09). Whether fast-growth alerts buy. Overridable via `/config fast_growth_buy` (see spec 07). |
| `autoBuy` | `creatorEnabled` | `true` | `readBoolean`; `AUTO_BUY_CREATOR_ENABLED` (2026-12-09). Whether creator wallet alerts buy. Overridable via `/config creator_buy` (see specs 07/08). |
| `autoBuy` | `botUsername` | `trojan` (was `solana_trojanbot` before the 2026-12-11 Trojan rebrand) | trim, fallback if blank; `AUTO_BUY_BOT_USERNAME` |
| `autoBuy` | `amountSol` | `0.3` | `readPositiveNumber` (> 0); `AUTO_BUY_AMOUNT_SOL`. Overridable at runtime via `/config set amount_sol` (see spec 07). Change 2026-12-09. |
| `autoBuy` | `maxPerDay` | `1` (integer ≥ 0) | range; `AUTO_BUY_MAX_PER_DAY`. `0` blocks every buy. |
| `autoBuy` | `maxMarketCapUsd` | `700000` | `readNonNegativeNumber`; `AUTO_BUY_MAX_MC_USD`. `0` = no max. Overridable via `/config set max_mc` (accepts compact `750k`/`1M`). Change 2026-11-27. |
| `autoBuy` | `responseTimeoutMs` | `30000` (range 1000–300000) | `readIntegerInRange`; `AUTO_BUY_RESPONSE_TIMEOUT_MS` |
| `autoBuy` | `apiId` | `undefined` | `readOptionalPositiveInteger`; `TG_API_ID`. Optional unless auto buy is enabled — error message names the key, never the value. |
| `autoBuy` | `apiHash` | `undefined` | `readOptionalSecret` (trim only, value never echoed); `TG_API_HASH` |
| `autoBuy` | `session` | `undefined` | `readOptionalSecret`; `TG_USER_SESSION`. Full-access account credential — never log. |
| `autoBuy` | `statePath` | `data/auto-buy-state.json` | trim, fallback if blank; `AUTO_BUY_STATE_PATH` |

`getMissingAutoBuyKeys(config: AutoBuyConfig): string[]` (2026-11-27) returns which of `TG_API_ID`/`TG_API_HASH`/`TG_USER_SESSION` are absent; `startMonitor` fails fast with those key names when `autoBuy.enabled` is true. The TG keys are deliberately **not** in `requiredKeys`, so the monitor boots normally with auto buy off.

Note: `readNonNegativeNumber`/`readNumber` are not bounded above; a `MAX_RUG_RATIO=99` passes validation and is only noticeable by the absence of alerts.

### `src/config-overrides.ts` (2026-11-27)

| Export | Type | Signature / shape |
|---|---|---|
| `FastGrowthOverrides` | type | `{ minHolderCount?: number; minMarketCapUsd?: number; autoBuyEnabled?: boolean; autoBuyFastGrowthEnabled?: boolean; autoBuyCreatorEnabled?: boolean; autoBuyAmountSol?: number; autoBuyMaxPerDay?: number; autoBuyMaxMarketCapUsd?: number; creatorWallets?: string[]; removedCreatorWallets?: string[] }` — auto-buy keys added 2026-11-27 (applied over `config.autoBuy.enabled`/`maxPerDay`/`maxMarketCapUsd`); mode flags + amount 2026-12-09; `creatorWallets` 2026-12-10: runtime-added watched wallets (validated base58, appended over `WATCHED_CREATOR_WALLETS`); `removedCreatorWallets` 2026-12-11: deny-list of removed wallets (validated base58) — `applyFastGrowthOverrides` filters the env-loaded list against it before appending, so a removed wallet stays removed across restarts even if it is still in `WATCHED_CREATOR_WALLETS` |
| `ConfigOverridesStore` | class | `constructor(path: string)`; `read(): Promise<FastGrowthOverrides>` (returns `{}` on ENOENT; drops invalid values — only non-negative safe integers survive normalization; booleans for the toggle keys; positive numbers for `autoBuyAmountSol`; base58-valid strings for `creatorWallets`/`removedCreatorWallets`); `write(overrides): Promise<void>` (mkdir + tmp file + rename, same pattern as `TokenPerformanceStore`) |
| `applyFastGrowthOverrides` | function | `(config: AppConfig, overrides: FastGrowthOverrides): void` — **mutates** `config.fastGrowth` and `config.autoBuy` in place; `removedCreatorWallets` (2026-12-11) **reassigns** `config.creatorWatch.wallets` to the env list minus the deny-list, then `creatorWallets` entries are **appended** (deduped); absent keys leave the env-loaded value untouched. Runs at startup before the `CreatorWalletWatcher` is built, so the reassignment is safe |
| `isSolanaWalletAddress` | function | `(value: string): boolean` — 2026-12-10. `/^[1-9A-HJ-NP-Za-km-z]{32,44}$/` (base58, excludes `0`, `O`, `I`, `l`). Shared by the overrides normalizer and the Telegram add-wallet flow. |

Overrides win over `.env`: `startMonitor` (`src/monitor.ts:15-17`) reads the store and applies it before building clients, and `/config set` both mutates the live config (shared reference, effective on the next poll) and persists the file. There is no locking between `read` and `write` — fine for a single-operator bot, but two near-simultaneous `/config set` commands could lose one update.

### `src/retry.ts`

| Export | Type | Signature |
|---|---|---|
| `RetryPolicy` | type | `{ maxAttempts, baseDelayMs, maxDelayMs }` (`src/retry.ts:1-5`) |
| `HttpRequestError` | class | `constructor(service: string, status: number, operation: string)`; `message = "<service> <operation> failed with HTTP <status>"` (`src/retry.ts:7-16`) |
| `withRetry` | function | `withRetry<T>(operation: () => Promise<T>, policy: RetryPolicy, shouldRetry: (error: unknown) => boolean = isRetryableError): Promise<T>` (`src/retry.ts:18-22`) |

### `src/main.ts`

No exports. ESM entrypoint: `main()` → `loadConfig()` → `await startMonitor(config)`; `.catch` handler that prints `error.message` and sets `process.exitCode = 1` (`src/main.ts:1-24`).

### Shims (`src/node-shims.d.ts`, `src/types/runtime.d.ts`)

Global ambient declarations, no runtime exports:

- `node-shims.d.ts` stubs `node:child_process` (`execFile`), `node:fs/promises` (`mkdir`, `readFile`, `rename`, `writeFile`), `node:path` (`dirname`), `node:util` (`promisify`), and declares the global `const process` with `env`, `exitCode?`, `exit()`, `loadEnvFile?` (`src/node-shims.d.ts:1-25`).
- `types/runtime.d.ts` declares `const process` again with only `env`, `exitCode?`, `loadEnvFile?` (`src/types/runtime.d.ts:1-5`). The two `process` declarations are **duplicated** and coexist because `skipLibCheck: true` in `tsconfig.json` suppresses the error; without that flag, `tsc` would fail on redeclaration (verified: `yarn run check` passes with the current config).
- The stubs use lax signatures (`...args: unknown[]`, `Promise<any>` in `promisify`): they provide minimal typing, not real safety. **Ambiguity**: why two files with partial overlap exist (`process` is in both) is not explained in the code; `runtime.d.ts` looks like a leftover or a variant for another compilation environment.

## Internal behavior

### `.env` loading and required validation (`src/config.ts:71-78`, `138-159`)

1. `loadProjectEnvFile()` calls `process.loadEnvFile?.(".env")` (native Node API ≥ 20.12). If the error is `ENOENT` (`.env` does not exist) it is ignored; any other error propagates.
2. Required: `["GMGN_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]` (`src/config.ts:159`). "Missing" = absent or blank (whitespace only, `isBlank` in `src/config.ts:248-250`). If any is missing, `throw new ConfigError(missingKeys)` — the message lists **only key names**, never values: this is the "no secret leakage" guarantee.
3. Generic parse errors (`new Error(...)`) do include the raw received value (e.g. `readIntegerInRange`, `src/config.ts:328`). This is not a problem with the current keys (numbers, non-sensitive enums) but an error in a URL prints the URL as-is.

Important gotcha: the `env` parameter is evaluated **before** the body runs, but the default is the reference to `process.env`, which `loadEnvFile` mutates in-place → `.env` values are indeed visible in the default. However, if a caller (test) passes its own `env` object, the loaded `.env` **does not** land in that object and required validation fails. Also, `loadEnvFile` does not overwrite variables already present in `process.env` (Node's default behavior).

### Normalizers (private, `src/config.ts:252-350`)

| Function | Semantics |
|---|---|
| `readUrl(value, fallback)` | Trim; if blank uses fallback; `new URL(raw).origin` — **discards path, query, and credentials** (see Edge cases). |
| `readPositiveInteger` | Safe integer and `> 0`; generic error with the raw value. |
| `readCsv(value, fallback=[])` | Split by `,`, trim, discard empty items. Case-preserving (no lowercasing; matters for launchpads like `Pump.fun`). |
| `readEnum(value, allowed, fallback)` | Blank → fallback; non-blank invalid value → `throw` (no coercion or silent default). Case-sensitive. |
| `readNumber` / `readNonNegativeNumber` | `Number(value)`, must be finite; the non-negative one additionally rejects `< 0`. Accepts floats, exponents, etc. |
| `readIntegerInRange(value, fallback, min, max)` | Blank → fallback; then `Number.isSafeInteger` and inclusive range. |
| `readBoolean(value, fallback)` | Blank → fallback; truthy: `1,true,yes,y,on`; falsy: `0,false,no,n,off` (trim + lowercase); anything else → `throw`. |

### Multi-chain profiles (`src/config.ts:160-246`)

`readTrendingProfiles` flow:

1. **Chains** (`readTrendingChains`, `src/config.ts:197-210`): `TRENDING_CHAINS` (CSV) takes priority; if blank, `TRENDING_CHAIN` or `"sol"` is used. Each value goes through `readEnum` (invalid value → throw). Duplicates are deduplicated preserving order; the **first element is the primary profile** (the one spread into `config.trending` and feeding `monitor.ts` as the default chain).
2. **Single vs multi mode**: `useGlobalLaunchpadSettings = chains.length === 1` (`src/config.ts:169`). With a single chain, the global vars (`TRENDING_PLATFORMS`, `REQUIRE_LAUNCHPAD_MATCH`, `PUMPFUN_ADDRESS_SUFFIX*`) always apply to that chain.
3. **Per-chain override**: `readChainEnv(env, key, chain, useGlobalFallback)` reads `KEY_<CHAIN_UPPER>` first and only falls back to the global var if `useGlobalFallback` (`src/config.ts:212-219`). E.g.: `TRENDING_INTERVAL`, `TRENDING_LIMIT`, `TRENDING_ORDER_BY`, `TRENDING_DIRECTION` support a per-chain suffix.
4. **Pump.fun anti-contamination rule** (`shouldUseGlobalLaunchpadSettings`, `src/config.ts:230-242`): in multi-chain mode, the global `TRENDING_PLATFORMS` var is **not** applied to non-sol chains if its value is exactly `["Pump.fun"]` (case-insensitive comparison after CSV). This is the mechanism that prevents accidentally applying `Pump.fun` to Robinhood. If the user sets `TRENDING_PLATFORMS=Pump.fun,letsbonk` in multi-chain mode, it does apply to all chains (observation: probably unintended behavior but allowed).
5. **Per-profile defaults** (`src/config.ts:177-193`):
   - `interval` `1m`, `limit` 50 (range 1–100), `orderBy` `volume`, `direction` `desc`.
   - `launchpadPlatforms`: default `["Pump.fun"]` only for `sol`, `[]` for the rest (`defaultLaunchpadPlatforms`, `src/config.ts:244-246`); override via `TRENDING_PLATFORMS[_<CHAIN>]`.
   - `requireLaunchpadMatch`: default `true` if there are configured platforms (global or per-chain) **or** if `chain === "sol"`; otherwise `false`. In other words: setting `TRENDING_PLATFORMS_ROBINHOOD=pons` implicitly enables matching.
   - `addressSuffixFallback` default `false`; `fallbackAddressSuffix` default `"pump"`.

### Retry (`src/retry.ts:18-60`)

1. Loop `attempt = 1..maxAttempts`. If the operation resolves, return.
2. On error: if it is the last attempt or `shouldRetry(error)` is false, rethrow the original error.
3. Otherwise, wait `getBackoffDelayMs(policy, attempt)`.
4. Backoff (`src/retry.ts:50-56`): `delay = min(baseDelayMs * 2^(attempt-1), maxDelayMs) + floor(cappedDelay * 0.2 * Math.random())`. That is: pure exponential per attempt, hard cap, and **additive jitter of 0–20% of the already-capped delay** (not a random interval `[0, delay]`; the minimum possible value is the capped delay itself).
5. Default retryable errors (`isRetryableError`, `src/retry.ts:42-48`): `HttpRequestError` with status 408, 429, or ≥ 500; **any** `TypeError` (intent: `fetch` network failures, but it is broader — see Edge cases). 4xx errors other than 408/429 are not retried.

## Dependencies and integration

- **Who uses `loadConfig`/`AppConfig`**: only `src/main.ts:5` executes it; the object travels to `startMonitor(config)` (`src/monitor.ts:14`), and from there to `GmgnClient`, `TelegramNotifier`, `TelegramCommandHandler`, and `FastGrowthDetector` (all receive `AppConfig` or sub-objects; see `src/fast-growth-alert.ts:78`, `src/telegram-command-handler.ts:27`, `src/gmgn-client.ts:93`, `src/telegram-notifier.ts:40`).
- **Config type consumers**: `telegram-command-handler.ts:221-225` uses `TrendingChain`/`isTrendingChain` (to validate the chain command argument) and `token-performance-service.ts:1`; `monitor.ts:1` (loop per chain) and `token-performance-service.ts` use `TrendingProfile`.
- **`withRetry`/`HttpRequestError`/`RetryPolicy`**: `telegram-notifier.ts` (`setMyCommands`, `sendMessage`, `getUpdates`, `src/telegram-notifier.ts:50,79,103`) and `gmgn-client.ts:112` (OpenAPI requests). Both build `HttpRequestError` with the HTTP status when `!response.ok`. The `retryPolicy` they receive comes from `config.retry`. The smokes (`src/smoke-*.ts`) do not use retry.
- **Shims**: they enable the `node:*` imports and the global `process` without `@types/node`; the `process.loadEnvFile` typing in the shim is what makes `config.ts:140` possible.
- External data: none. Only reads from `process.env` and (best-effort) the `.env` file in the cwd.

## Related configuration

Consumed entirely via `process.env` (see the `AppConfig` table for defaults and ranges). Keys:

- Required: `GMGN_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
- URLs: `GMGN_BASE_URL`, `TELEGRAM_API_BASE_URL`.
- Sources: `GMGN_MARKET_SOURCE`, `GMGN_CLI_COMMAND`.
- Polling: `POLL_INTERVAL_MS`, `COMMAND_POLL_INTERVAL_MS`, `WATCHED_TOKEN_ADDRESSES`.
- Analytics: `TOKEN_ANALYTICS_STORE_PATH`, `DEFAULT_TRACK_HOURS`, `ALERT_HISTORY_TTL_MS`.
- Config overrides: `CONFIG_OVERRIDES_STORE_PATH`.
- Retry: `RETRY_MAX_ATTEMPTS`, `RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS`.
- Trending: `TRENDING_CHAIN`, `TRENDING_CHAINS`, `TRENDING_INTERVAL`, `TRENDING_LIMIT`, `TRENDING_PLATFORMS`, `TRENDING_ORDER_BY`, `TRENDING_DIRECTION`; per-chain overrides: `TRENDING_INTERVAL_<CHAIN>`, `TRENDING_LIMIT_<CHAIN>`, `TRENDING_PLATFORMS_<CHAIN>`, `TRENDING_ORDER_BY_<CHAIN>`, `TRENDING_DIRECTION_<CHAIN>`, `REQUIRE_LAUNCHPAD_MATCH_<CHAIN>`, `PUMPFUN_ADDRESS_SUFFIX_FALLBACK_<CHAIN>`, `PUMPFUN_ADDRESS_SUFFIX_<CHAIN>` (suffix = chain in uppercase, e.g. `ROBINHOOD`).
- Fast-growth: `MIN_VOLUME_USD`, `MIN_SWAPS`, `MIN_LIQUIDITY_USD`, `MIN_PRICE_CHANGE_PERCENT`, `MIN_HOT_LEVEL`, `MIN_BUY_SELL_RATIO`, `VOLUME_GROWTH_MULTIPLIER`, `ALERT_COOLDOWN_MS`, `MIN_TRADER_SCORE`, `MIN_HOLDER_COUNT`, `MIN_MARKET_CAP_USD`, `MAX_TOP_10_HOLDER_RATE`, `MIN_SMART_DEGEN_COUNT`, `MIN_RENOWNED_COUNT`, `MAX_RUG_RATIO`, `MAX_BUNDLER_RATE`, `MAX_INSIDER_RATE`.

The `.env` file is looked up relative to the **cwd** (`".env"`, `src/config.ts:140`), not relative to the repo root; `yarn start`/`dev` satisfy this, but running the binary from another directory silently ignores the file (then failing on required keys).

## Edge cases and known risks

1. **`readUrl` discards the path** (`src/config.ts:252-256`): returns `url.origin`. If someone configures `GMGN_BASE_URL=https://openapi.gmgn.ai/v1`, the effective value is `https://openapi.gmgn.ai`. Also, an invalid URL throws the raw `TypeError` from the `URL` constructor (not a `ConfigError` or friendly message).
2. **Additive jitter, not bounded below** (`src/retry.ts:50-56`): the real delay is always ≥ `min(base*2^n, max)`; with `RETRY_BASE_DELAY_MS=5000` and `RETRY_MAX_DELAY_MS=5000`, every retry waits 5000–6000 ms. And if `baseDelayMs > maxDelayMs` (possible via env: both are validated separately), the first retry is already flattened to the cap.
3. **Every `TypeError` is retryable** (`src/retry.ts:47`): a programming bug that throws `TypeError` (e.g. mishandled `JSON.parse`) will be retried `maxAttempts` times with backoff before failing, delaying the real error and triggering unnecessary delays in the loops.
4. **Parse messages include raw values** (`src/config.ts:262,303,328,349`): does not affect secrets today (the sensitive parsers are the 3 required keys, which only report names), but if a secret var with validated parsing is ever added, its value could end up in logs.
5. **`.env` relative to cwd + external `env` object**: (a) when running from another directory the file is not loaded and the app dies on required keys; (b) passing a custom `env` to `loadConfig` makes `.env` load into `process.env` but not into that object, breaking validation — relevant if `loadConfig` is ever tested with an injected env.
6. **Duplicated `process` declarations** between `src/node-shims.d.ts:20` and `src/types/runtime.d.ts:1`: it only compiles thanks to `skipLibCheck`; removing that flag from `tsconfig.json` would break the build. The `node:*` stubs are intentionally lax (`unknown[]`, `any`) and do not reflect Node's real signatures.
7. **`main.ts` treats `ConfigError` and `Error` the same** (`src/main.ts:9-19`): prints `message` without a stack and exits with code 1; a non-`Error` throws prints only `"Unknown fatal error"`, losing all information. It uses `process.exitCode` (not `process.exit`), which lets pending handles finish — irrelevant here because nothing is pending after a startup failure.
8. **Case-sensitive enums**: `TRENDING_CHAIN=SOL` throws (Telegram commands do normalize with lowercase, `telegram-command-handler.ts:225`, but config does not).
9. **`config.trending` is an alias of the first profile**: mutating `config.trending.limit` does not affect `config.trending.profiles[0]` if it was destructured earlier; current code does not mutate, but a future agent might assume they are the same reference (the spread creates a new object, `src/config.ts:113-116`).
