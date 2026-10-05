---
module: gmgn-client
path: src/gmgn-client.ts
updated: 2026-10-05
---

## Purpose

The bot's GMGN data client. It has two responsibilities:

1. **Trending sources**: fetch the trending token ranking per chain. It supports two mutually exclusive sources (selected via config, not per call):
   - `cli` (default): runs the local binary `gmgn-cli market trending --raw` via `execFile` and parses its stdout as JSON.
   - `openapi` (diagnostic fallback): `GET {baseUrl}/v1/market/rank` from GMGN's official OpenAPI.
2. **Token data via OpenAPI**: `getTokenProfile` (best-effort merge of `/v1/token/info` + `/v1/token/security`) and `getTokenTopHolders` (`/v1/market/token_top_holders`), used by the Telegram commands (`/analyze`, `/track`, `/missed`) and by the holder enrichment before an alert.

The entire parsing layer is **defensive**: the GMGN API is volatile and returns numbers as strings, unstable nested structures, and varying envelopes, so the module normalizes towards `TrendingToken`/`TokenTopHolder` instead of trusting the declared types.

## Public API

### Exported types

- `TrendingToken` (`src/gmgn-client.ts:5`): normalized trending token. All numeric fields are `number | string` (the API may return strings) and almost everything is optional. Relevant fields:
  - Identity: `address` (required after normalization), `symbol`, `name`, `chain`, `rank`, `hot_level`.
  - Launchpad/source: `launchpad_platform`, `launchpad`, `exchange` (all `string | string[]` except `exchange`).
  - Metrics: `price`, `market_cap`, `liquidity`, `volume`, `swaps`, `buys`, `sells`, `holder_count`, `creation_timestamp`.
  - Momentum: `price_change_percent`, `price_change_percent1m`, `price_change_percent5m`, `price_change_percent1h`.
  - Risk/manipulation: `rug_ratio`, `is_wash_trading` (`boolean | string | number`), `rat_trader_amount_rate`, `bundler_rate`, `top_10_holder_rate`, `smart_degen_count`, `renowned_count`.
- `TokenTopHolder` (`src/gmgn-client.ts:37`): holder of a token. Useful fields documented in ARCHITECTURE.md: `address`, `account_address`, `addr_type`, `exchange`, `wallet_tag_v2`, `amount_cur`, `usd_value`, `amount_percentage`, `buy_volume_cur`, `sell_volume_cur`, `profit`, `realized_profit`, `unrealized_profit`, `transfer_in`, `is_new`, `is_suspicious`, `is_on_curve`, `tags`, `maker_token_tags`. Same as `TrendingToken`: numerics as `number | string`, flags as `boolean | string | number`.

Internal types (not exported, relevant to understanding the parsing): `GmgnEnvelope<TData>` (`src/gmgn-client.ts:60` — `{code, data?, message?, error?}`), `TrendingRankData` (`:67` — candidate containers `rank|list|tokens|items|result|rows|data`), `TopHoldersData` (`:77` — `list|holders|data|result`), `QueryParams`, `MarketSource = "cli" | "openapi"` (`:84-85`).

### Class `GmgnClient` (`src/gmgn-client.ts:89`)

Positional constructor — the order matters and is easy to swap by accident:

```ts
constructor(apiKey, baseUrl, retryPolicy, marketSource, cliCommand) // src/gmgn-client.ts:90-96
```

- `getJson<TResponse>(path, params = {}): Promise<TResponse>` (`:98`) — generic HTTP GET against `baseUrl`. Builds the query with `URL.searchParams` (array values are repeated as repeated keys, `:101-110`), headers `accept`/`content-type: application/json` and `X-APIKEY: <apiKey>` (`:115-119`). Wraps the fetch in `withRetry`; any non-OK status throws `HttpRequestError("GMGN", status, ...)` (`:122-124`), which `withRetry` retries only for 408/429/5xx (`src/retry.ts:42-48`).
- `getTrendingRank(params: {chain, interval, limit, orderBy, direction}): Promise<TrendingToken[]>` (`:132`) — **market polling entry point**. Dispatches to CLI or OpenAPI depending on `marketSource` (`:139-144`). In both cases it forces `chain: params.chain` onto every returned token (`:211`, `:253`), because the API does not always include it.
- `getTokenProfile(chain, address, interval = "1m"): Promise<TrendingToken>` (`:146`) — calls `/v1/token/info` and `/v1/token/security` in parallel with `Promise.allSettled` (`:147-150`). Failure rules:
  - Both rejected → throws `Error` with both messages (`:152-156`).
  - One fails → returns the other's data without error (silent; **observation**: there is no log of the side that failed).
  - Merge with `mergeDefined` (info first, security overwrites only defined keys, `:161-165`, `:504-516`) and `address`/`chain` forced at the end.
- `getTokenTopHolders(chain, address, limit = 100): Promise<TokenTopHolder[]>` (`:168`) — `GET /v1/market/token_top_holders` with `limit` clamped to `[1, 100]`, `order_by=amount_percentage`, `direction=desc` (`:173-179`). If `extractTopHolders` finds no recognized container it throws `Error` with `describeResponseShape(data)` (`:183-185`).

## Internal behavior

### CLI source (`getTrendingRankFromCli`, `:214-257`)

1. Fixed args: `market trending --chain <c> --interval <i> --limit <n> --order-by <o> --direction <d> --raw` (`:221-235`).
2. `execFileAsync` (promisified `execFile`, no shell — no command injection; `cliCommand` is a path, not a shell string) with:
   - `env: { ...process.env, GMGN_API_KEY: this.apiKey }` — the API key is injected as an environment variable into the child process, not via CLI arg (`:240-243`).
   - `maxBuffer: 10 MB` (`:244`) — trending with a high limit can produce large stdout.
3. Full `JSON.parse(stdout)`; the result is passed to `extractTrendingTokens`. **Observation**: if the CLI prints any extra line (banner, warning) before/after the JSON, the whole parse fails and is reported as "non-JSON output" (`formatCliError`, `:535-537`).
4. Any exception (spawn, parse, extraction) is wrapped in an `Error` with a readable message via `formatCliError` (`:254-256`, `:530-544`): special case `ENOENT` → "command not found, run yarn install" (`:531-533`).
5. **There is no retry on the CLI path**: `withRetry` only wraps HTTP (`getJson`). A binary failure kills that market poll; the loop in `monitor.ts` retries it on the next cycle.

### OpenAPI source (`getTrendingRankFromOpenApi`, `:190-212`)

`GET /v1/market/rank` with the same params mapped to snake_case (`order_by`, `direction`, `:197-203`). If `extractTrendingTokens` returns 0 tokens, it logs a warning with the response shape (`:207-209`) — this is the key signal of the diagnostic mode for detecting API shape changes.

### OpenAPI envelope (`getOpenApiData`, `:259-275`)

- Injects `timestamp` (epoch seconds) and `client_id: crypto.randomUUID()` into **every** OpenAPI query (`:260-264`) — the anti-replay signature GMGN requires. `crypto.randomUUID` is the WebCrypto global (Node ≥ 19).
- Validates `String(envelope.code) !== "0"` → throws with `error ?? message ?? code` (`:266-268`); `data === undefined` → throws (`:270-272`). String comparison because `code` may come back numeric.

### Defensive extraction and normalization (lib functions, `:278-516`)

- `extractTrendingTokens(value)` (`:278-298`): recursive. If array → `flatMap(normalizeTrendingToken)`. If record → tries containers in order `rank, list, tokens, items, result, rows` and, if none yields tokens, descends into `.data`. Returns `[]` if nothing matches (does not throw).
- `normalizeTrendingTokenLike(value, fallbackAddress?, interval?)` (`:353-415`) — the heart of the module. Rules:
  - If `value.token` is a record, it flattens it: `{...value.token, ...value}` (the wrapper wins over the nested) and recurses (`:358-364`).
  - Reads nested sub-records: `price`, `pool`, `stat`, `dev`, `wallet_tags_stat` (`:366-370`).
  - `address` is resolved by alias `address → token_address → contract_address → ca → fallbackAddress` (`:374-378`); if it ends up empty/undefined, **the token is silently discarded** (returns `[]`, `:380-382`). Consequence: a trending item without an address not only fails, it can also make `extractTrendingTokens` keep looking in another container.
  - The rest of the raw object is preserved as-is (`...value`) and only fields with alias/fallback logic are overwritten. Main aliases:
    - `price`: `price.price` if a record, otherwise the flat value (`:372`).
    - `market_cap`: `market_cap → marketcap → usd_market_cap → fdv → mcap`; if nothing, **computed** as `price × (circulating_supply ?? total_supply)` (`:388-394`). *Ambiguity*: using `fdv` as market cap and `total_supply` as circulating can overestimate the real market cap.
    - `liquidity`: `liquidity → liquidity_usd → liquidityUsd`, fallback `pool.liquidity` (`:395`).
    - `volume/swaps/buys/sells` (per interval, `readIntervalMetric` `:445-453`): first flat keys like `{base}_{interval}`, `{base}{interval}`, `{base}_usd_{interval}`, `{base}Usd{interval}` and then generic `{base}`, `{base}_24h`, `{base}24h`, `{base}_1h`, `{base}1h` (`intervalMetricKeys`, `:455-467`); if no flat key, same search inside the nested `price` record. *Ambiguity*: for `swaps`/`buys`/`sells`, `_usd_` keys are also accepted, which semantically would be dollars, not counts — if the API mixes shapes, a consumer could receive USD where it expected a count (the `fast-growth-alert` consumer converts with `Number()`, so the risk is semantic, not a crash).
    - `hot_level`: flat or `price.hot_level` (`:400`).
    - `launchpad_platform`: `launchpad_platform ?? launchpad ?? platform` (`:401`) — the alias chain is what lets the `monitor.ts` filter match `Pump.fun`/`pons`.
    - Price changes: flat (`price_change_percent`, `change`, `change1m`…) or **computed** `((current - price_{interval}) / price_{interval}) * 100` with a `previous > 0` guard (`:402-407`, `:480-489`).
    - Holders/risk: `holder_count ?? holders ?? stat.holder_count`; `rat_trader_amount_rate ?? insider_rate ?? stat.top_rat_trader_percentage`; `bundler_rate ?? bundler_trader_amount_rate ?? stat.top_bundler_trader_percentage`; `top_10_holder_rate ?? top10_holder_rate ?? stat/dev.top_10_holder_rate`; `smart_degen_count ?? wallet_tags_stat.smart_wallets`; `renowned_count ?? wallet_tags_stat.renowned_wallets` (`:408-413`).
- `extractTopHolders` (`:304-330`): just as tolerant as trending but with an extra flag: returns `{holders, foundContainer}`. `foundContainer` is true only if it found an array (even if empty after normalization), which distinguishes "API returned unknown shape" (throws) from "real holders but none with address" (returns `[]`).
- `normalizeTopHolder` (`:332-347`): the only transformation is renaming `address ?? wallet_address` to `address`; without a valid address it is discarded. **All other fields pass through raw** with an `as TokenTopHolder` cast — consumers (`token-performance-store.ts`) must keep assuming strings.
- Numeric helpers: `toNumber` (`:491-502`) accepts a number or a parseable string, rejects non-finite; `readFirstMetric` (`:433-443`) skips `undefined`/`null`/`""`.
- `normalizeTokenLike` (`:349-351`): used by `getTokenProfile`; takes the first normalized token or returns `{address: fallbackAddress}` — the profile always has an address even if the payload is garbage.

## Dependencies and integration

**Who uses it** (instantiation in `src/monitor.ts:15-21` and `src/smoke-gmgn-trending.ts:6-12`):

- `monitor.ts` — market loop: `getTrendingRank` per `TrendingProfile` (`src/monitor.ts:45-51`); the result feeds `filterByLaunchpadSource`, the watchlist, and `FastGrowthDetector`.
- `token-performance-service.ts` — `getTokenProfile` for `/analyze`, `/track`, `/missed` and refreshing tracked tokens; `getTokenTopHolders` only for tokens that already passed the fast-growth scan (`src/token-performance-service.ts:58`).
- `token-performance-store.ts` — imports the `TrendingToken`/`TokenTopHolder` types to persist metrics and holders.
- `fast-growth-alert.ts` — imports `TrendingToken` for scoring; converts the `number | string` fields to number in its own layer.

**Who it calls**:

- Child process `gmgn-cli` (`execFile`, no shell) with `GMGN_API_KEY` in env.
- HTTP `GET {GMGN_BASE_URL}/v1/market/rank`, `/v1/token/info`, `/v1/token/security`, `/v1/market/token_top_holders` (via `getJson` + `withRetry` from `src/retry.ts`).

**Input/output data**: input is raw GMGN JSON (CLI stdout or OpenAPI envelope); output is `TrendingToken[]` with guaranteed `chain` and guaranteed `address` (other fields may be missing or come as strings).

## Related configuration

Consumed via `AppConfig.gmgn` (`src/config.ts:88-93`) and `.env`:

- `GMGN_API_KEY` (required): used as the `X-APIKEY` header in OpenAPI and as the `GMGN_API_KEY` env var for the `gmgn-cli` process.
- `GMGN_BASE_URL` (optional, default `https://openapi.gmgn.ai`): base for the OpenAPI routes. The CLI path ignores it completely.
- `GMGN_MARKET_SOURCE` (optional, default `cli`; values `cli` | `openapi`): selects the trending source. `openapi` is diagnostic only.
- `GMGN_CLI_COMMAND` (optional, default `./node_modules/.bin/gmgn-cli`): path to the binary, relative to the CWD.
- `RETRY_MAX_ATTEMPTS`, `RETRY_BASE_DELAY_MS`, `RETRY_MAX_DELAY_MS`: retry policy that applies **only to OpenAPI HTTP calls**, not to the CLI spawn.

`config.ts` builds the trending parameters (`TRENDING_CHAIN(S)`, `TRENDING_INTERVAL`, `TRENDING_LIMIT`, `TRENDING_ORDER_BY`, `TRENDING_DIRECTION`) as `TrendingProfile` and they arrive as an argument to `getTrendingRank`; this module does not read them from env directly.

## Edge cases and known risks

- **Token without address is silently discarded** (`src/gmgn-client.ts:380-382` and `:339-341` for holders). If GMGN renames the address field, the entire trending empties without an explicit error; the observable symptom is the "returned 0 tokens" warning (`:208`, `:250`).
- **`extractTrendingTokens` prefers the first non-empty container** (`:287-295`): if the API returns a wrapper with a scalar `rank` field (e.g. a global rank) that is not an array, it is ignored and the search continues — but if several containers coexist with distinct data, only the first one with tokens is used.
- **CLI path has no retry and no explicit timeout**: `execFile` inherits the default behavior (no `timeout` in options → waits indefinitely if the binary hangs). A hung `gmgn-cli` blocks the market poll until the process dies.
- **`JSON.parse(stdout)` is all-or-nothing**: any extra output from the CLI breaks the parse. The resulting error is informative (`formatCliError`, `:530-544`) but not recoverable at runtime.
- **Computed market cap can be disguised FDV** (`:388-394`, `:469-478`): fallback to `fdv`/`total_supply` without distinguishing circulating supply from total. Downstream, `MAX_TOP_10_HOLDER_RATE` and volume thresholds are unaffected, but any future logic over market cap inherits the imprecision.
- **Partial token profile without warning**: if only `/v1/token/info` (or only `/v1/token/security`) fails, `getTokenProfile` returns a unilateral merge without logging (`:152-159`). An `/analyze` against a down endpoint scores on incomplete data without indicating it.
- **`getTokenProfile` uses `interval = "1m"` by default** (`:146`) while polling uses `TRENDING_INTERVAL` (sometimes `1h`): the interval metrics of the profile may refer to a different window than trending's, a subtle source of inconsistency between the scan and `/analyze`.
- **`envelope.code` compared as string** (`:266`): covers numeric `code: 0`, but if GMGN ever uses success codes other than `"0"` (e.g. `"200"`), everything fails. There is no allowlist.
- **Boolean flags arrive as `boolean | string | number`** (e.g. `is_wash_trading`): conversion to boolean is delegated to consumers; there is no normalization of "1"/"true" in this module.
