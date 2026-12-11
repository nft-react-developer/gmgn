---
module: telegram
path: src/telegram-notifier.ts, src/telegram-command-handler.ts
updated: 2026-12-09
---

## Purpose

Two modules that implement the bot's entire Telegram layer:

- `src/telegram-notifier.ts`: minimal HTTP client over the Telegram Bot API (native fetch, no SDK). Exposes `TelegramNotifier` (message sending, command registration, update polling) and helpers to build messages with `code` entities (addresses copyable with one tap).
- `src/telegram-command-handler.ts`: application layer that polls incoming commands, validates the authorized `chat_id`, parses the text, and dispatches to the handlers (`/status`, `/config`, `/analyze`, `/track`, `/missed`, `/label`, `/review`, `/help`), delegating the actual analysis to `TokenPerformanceService` and the runtime filter overrides to `ConfigOverridesStore`.

They do not use real Telegram long polling (`timeout: 0`, short polling in a loop); the frequency is controlled by `COMMAND_POLL_INTERVAL_MS`.

## Public API

### `src/telegram-notifier.ts`

Exported types:

- `TelegramUpdate`: `{ update_id: number; message?: { text?: string; chat: { id: number | string } }; callback_query?: { id: string; data?: string; message?: { chat: { id: number | string } } } }` — deliberate subset of Telegram's real update; text messages and inline-button callbacks only. **Change 2026-11-27**: added `callback_query`.
- `TelegramBotCommand`: `{ command: string; description: string }`.
- `TelegramMessageEntity`: `{ type: "code"; offset: number; length: number }` — only `code` entities are supported.
- `TelegramInlineButton` (2026-11-27): `{ text: string; callback_data: string }`.
- `TelegramMessage`: `{ text: string; entities?: TelegramMessageEntity[]; reply_markup?: { inline_keyboard: TelegramInlineButton[][] } }` — `reply_markup` added 2026-11-27, passed through to the API payload as-is.

Class `TelegramNotifier` (`src/telegram-notifier.ts:35`):

- `constructor(botToken: string, chatId: string, apiBaseUrl: string, retryPolicy: RetryPolicy)` — everything by injection; reads no env or globals.
- `sendMessage(message: string | TelegramMessage): Promise<void>` (`src/telegram-notifier.ts:43`) — sends to the configured `chatId` (the operator's chat).
- `sendMessageToChat(chatId: string, message): Promise<void>` (`src/telegram-notifier.ts:75`) — variant with explicit chat; **not used by the command handler** (commands always reply to the configured chat, not to the sender). Potentially used by other modules; today in the repo only `sendMessage` is consumed.
- `setMyCommands(commands: TelegramBotCommand[]): Promise<void>` (`src/telegram-notifier.ts:47`) — POST to `setMyCommands` with `commands` in JSON.
- `answerCallbackQuery(callbackQueryId: string): Promise<void>` (2026-11-27) — POST to `answerCallbackQuery`; stops the button's loading spinner. Does not validate `body.ok` (same gap as `sendMessage`).
- `getUpdates(offset?: number): Promise<TelegramUpdate[]>` (`src/telegram-notifier.ts:100`) — POST to `getUpdates` with `offset`, `timeout: 0`, and `allowed_updates: ["message", "callback_query"]` (callback_query added 2026-11-27). Throws `Error` if `body.ok` is false or `result` is undefined (`src/telegram-notifier.ts:123`).

Exported functions:

- `buildCodeMessage(text: string, values: string[]): TelegramMessage` (`src/telegram-notifier.ts:131`) — marks **all occurrences** of each value (deduplicated, empty values filtered out) as a `code` entity. Used by `/review`.
- `buildAddressCodeMessage(text: string, addresses: string[]): TelegramMessage` (`src/telegram-notifier.ts:140`) — same, but searches each address only within `Address: <address>` lines; the offset points to the address, not the prefix. Used by `/track`, `/analyze`, `/missed` (via `formatAnalysisTelegramMessage`).

### `src/telegram-command-handler.ts`

- `TELEGRAM_BOT_COMMANDS: TelegramBotCommand[]` — list of the 8 commands with their descriptions; single source of truth for `setMyCommands` and `/help`.
- `class TelegramCommandHandler`:
  - `constructor(telegram: TelegramNotifier, config: AppConfig, tokenPerformance: TokenPerformanceService, configOverrides: ConfigOverridesStore, autoBuyState: AutoBuyStateStore)` — **change 2026-11-27**: new 4th dependency for `/config` persistence. **Change 2026-12-04**: 5th dependency, the same `AutoBuyStateStore` instance the `AutoBuyer` uses, for the buys-today counter shown in `/config` and the reset action.
  - `discardPendingUpdates(): Promise<void>` (`src/telegram-command-handler.ts:31`) — makes a `getUpdates()` without offset and advances the internal offset, discarding commands accumulated while the bot was down.
  - `handlePendingCommands(): Promise<void>` (`src/telegram-command-handler.ts:36`) — main loop: fetch, offset advance, chat filter, parsing, and dispatch.

Relevant **non-exported** helper functions: `buildStatusMessage`, `buildHelpMessage`, `shortAddress` (`src/telegram-command-handler.ts:195` — truncates to `AAAA…ZZZZ` if >12 chars), `parseOptionalChain` (`:215`), `isTrendingChainValue` (`:224`), `formatError`.

## Internal behavior

### Polling loop and offset

1. `handlePendingCommands` calls `getUpdates(nextUpdateId)` (`src/telegram-command-handler.ts:37`). On the first run, `nextUpdateId` is `undefined` and the field is omitted from the payload (Telegram returns updates starting from the last unconfirmed one).
2. `advanceOffset` (`src/telegram-command-handler.ts:59`) updates `nextUpdateId = Math.max(nextUpdateId ?? 0, update_id + 1)` **before** processing the updates, even if they later fail. This guarantees at-most-once: a command that throws is not retried on the next poll.
3. `getUpdates` uses `timeout: 0` (`src/telegram-notifier.ts:111`): there is no long polling; each call is an immediate HTTP request, and the rate is set by the `runLoop` loop with `commandPollIntervalMs` (`src/monitor.ts:40-43`).
4. Errors from a command are caught per update (`src/telegram-command-handler.ts:51-55`) and reported to the chat as `Command failed: <message>`; the command loop never dies from a bad command (the `runLoop` in `monitor.ts:66` isolates the rest).

### Startup (in `monitor.ts`, not in these modules)

`startMonitor` (`src/monitor.ts:14`) orders: `setMyCommands(TELEGRAM_BOT_COMMANDS)` → startup message → `discardPendingUpdates()` → parallel loops. Command registration is wrapped in try/catch with only a `console.warn` (`src/monitor.ts:58-64`): if Telegram fails at startup, the bot keeps running but without the autocomplete menu.

### Parsing and dispatch

`handleAllowedCommand`:

- Silently ignores any text that does not start with `/`. **Change 2026-11-27**: the caller (`handlePendingCommands`) now routes non-command text to `handlePendingConfigInput` (button flow) and `callback_query` updates to `handleCallbackQuery`, so only real commands reach this method.
- Normalizes: `parts = text.trim().split(/\s+/)`, `command = parts[0].split("@")[0].toLowerCase()` — supports commands addressed to bots in groups (`/status@myBot`) and uppercase (`/STATUS`). **Gotcha**: `trim()` is applied after `startsWith("/")`, so a text like `" /status"` (leading space) is not treated as a command.
- Arguments: `args = parts.slice(1)`, with no format validation beyond what each handler performs.

Authorization (`isAllowedChat`, `src/telegram-command-handler.ts:65`): `String(chat.id) === config.telegram.chatId`. Unauthorized chats are discarded in **absolute silence**: nothing is replied, not even a "not authorized" message (anti-bot-enumeration). Since all sends use `sendMessage` (fixed chat), even a handler invoked from an authorized chat always replies to the configured chat.

### Handlers

- `/status`: static status message: trending profiles (chain, interval, launchpads or "all platforms"), `pollIntervalMs`, `minVolumeUsd`, `minSwaps`, `minHolderCount`, `minMarketCapUsd`, `analytics.storePath`. **Note**: hardcodes `"GMGN monitor status: running"`; it does not reflect the real state of the market loop.
- `/config` (2026-11-27, modes summary 2026-12-09, buy amount 2026-12-09): with no args, sends a compact summary of the runtime-adjustable filters (`min_holders`, `min_mc`; `0` renders as "off") plus the auto-buy state (`on 🤖`/`off`, amount, **buys today as `count/max` (2026-12-04, read live from `AutoBuyStateStore.readToday()`)**, max MC, target bot) and the per-mode buy toggles (`Fast-growth buy`, `Creator buy`) plus a `Creator wallets: n` count (see the 2026-12-09/2026-12-10 entries below), with an **inline keyboard** ("Set min holders", "Set min MC" with callback data `config:set:<key>`, "Set max buys/day" with `config:set:max_buys_day`, "Set max MC (buy)" with `config:set:max_mc`, "Set buy amount" with `config:set:amount_sol`, a "Turn auto buy ON|OFF" toggle with callback data `config:toggle:auto_buy`, a "Fast-growth buy ON|OFF" / "Creator buy ON|OFF" row with callbacks `config:toggle:auto_buy_fast_growth` / `config:toggle:auto_buy_creator`, a "Watched wallets (n)" button with callback `config:creator_wallets` (2026-12-10), and — **2026-12-04** — a "Reset buys today (n/max)" button with callback data `config:reset_buys_day`). `/config set min_holders <n>` / `/config set min_mc <usd>` / `/config set amount_sol <sol>` / `/config set max_buys_day <n>` / `/config set max_mc <usd>` remains as the text path. All numeric paths share `applyConfigValue`: `parseConfigValue` validates per key — plain non-negative safe integers for `min_holders`/`min_mc`/`max_buys_day` (0 disables the filter; for `max_buys_day` 0 blocks all buys), a positive finite SOL amount ≤ 100 for `amount_sol` (2026-12-09; 2026-12-11: must match a fixed Trojan button like `0.3`/`0.5`/`1` — custom values only appear as a button after being set manually in the Trojan chat), and `parseCompactUsd` for `max_mc` (accepts `750k`/`750K`/`1M`/`1m`/`1.5M`/plain `500000`, rounds to integer, `0` = no max). The value mutates the live config in place (`config.fastGrowth`, `config.autoBuy.amountSol`, `config.autoBuy.maxPerDay` or `config.autoBuy.maxMarketCapUsd`; the config object is shared by reference with the market loop, so the change applies from the next poll) and persists via `ConfigOverridesStore.write` (read-modify-write of `config.configOverrides.storePath`). Replies with the effective values and the store path. Unknown keys or bad values get a Usage/error reply with a per-key hint (`configValueHint`); a store write failure surfaces as the generic `Command failed:` message.
- `/config auto_buy on|off` (2026-11-27): boolean path handled before the numeric one (`handleAutoBuyCommand` → `applyAutoBuyEnabled`). Mutates `config.autoBuy.enabled` in place and persists `autoBuyEnabled` in the overrides store; the confirmation includes amount/daily-max/bot and a ⚠️ warning when turning it on. The toggle button reuses the same method with `!config.autoBuy.enabled`. Enabling without `TG_API_ID`/`TG_API_HASH`/`TG_USER_SESSION` is allowed here — the buy attempt then fails with a clear `failed` outcome (fail-fast only happens at startup, see spec 01).
- `/config fast_growth_buy on|off` and `/config creator_buy on|off` (2026-12-09): per-mode auto-buy toggles (`handleAutoBuyModeCommand` → `applyAutoBuyModeFlag`). `fast_growth_buy` mutates `config.autoBuy.fastGrowthEnabled` / persists `autoBuyFastGrowthEnabled`; `creator_buy` mutates `config.autoBuy.creatorEnabled` / persists `autoBuyCreatorEnabled`. Same in-place mutation + overrides persistence as `auto_buy`; the confirmation notes the master `auto_buy` state and warns when enabling. The `/config` summary shows both modes as `• Fast-growth buy: on|off` / `• Creator buy: on|off` and the inline keyboard has a "Fast-growth buy ON|OFF" / "Creator buy ON|OFF" button row (callbacks `config:toggle:auto_buy_fast_growth` / `config:toggle:auto_buy_creator`). These flags gate only the buy: alerts are always sent.
- `/config reset_buys` (2026-12-04): resets today's auto-buy counter to 0 via `AutoBuyStateStore.resetToday()` — no confirmation step, single tap/invocation. The "Reset buys today (n/max)" button (callback `config:reset_buys_day`) routes to the same `handleResetBuys` method. Replies `Daily buy counter reset: 0/<maxPerDay> buys today (UTC day <day>)...`; the effect is immediate because `AutoBuyer` re-reads the counter file on every buy attempt. This deliberately lets the operator bypass the UTC-day boundary, so `AUTO_BUY_MAX_PER_DAY` is a per-counter limit, not a hard daily cap once the reset exists.
- "Watched wallets" button (2026-12-10, callback `config:creator_wallets`): lists the watched creator wallets truncated (`first4...last4`) and arms a wallet-add input (`pendingWalletAdd`, mutually exclusive with `pendingConfigKey`). The next plain-text message is validated with `isSolanaWalletAddress` (base58, 32–44 chars): invalid → error reply and the pending state **stays**; valid → deduped push into `config.creatorWatch.wallets` (live, effective next poll because the monitor's `CreatorWalletWatcher` holds the same array reference), persisted as `creatorWallets` in the overrides store (appended over `WATCHED_CREATOR_WALLETS` at startup), and pruned from `removedCreatorWallets` if it was deny-listed (2026-12-11, so re-adding an env-listed wallet survives restart); reply confirms and re-lists. Duplicate → pending cleared with a "already watched" note. If `SOLANA_RPC_URL` is unset, wallets are still saved but the reply warns they will not be checked until the env is set and the bot restarts. New wallets are picked up by the window scan from the next poll: creations of the last ~25 minutes alert once (window model, spec 08 — there is no silent baseline).
- "Remove wallet" button (2026-12-11, callback `config:creator_wallets_remove`, next to "Watched wallets" in the `/config` keyboard): lists the watched wallets numbered and arms `pendingWalletRemove` (mutually exclusive with the other pending states; empty list → "nothing to remove" reply and no pending state). The next plain-text message must be an integer in `1..N`: invalid/out of range → error reply and the pending state **stays**; valid → the wallet is removed from `config.creatorWatch.wallets` **in place** (splice, so the live `CreatorWalletWatcher` array reference sees it from the next poll), dropped from `overrides.creatorWallets`, and appended to `overrides.removedCreatorWallets` (deny-list) so it does not come back from `WATCHED_CREATOR_WALLETS` on restart; store write, pending cleared, reply confirms and re-lists. `/cancel` clears either pending state.
- Button flow (2026-11-27): a `callback_query` from the authorized chat is answered (`answerCallbackQuery`, kills the spinner) and arms `pendingConfigKey`; the bot prompts for the value. The **next plain-text message** from the authorized chat is parsed as the value: valid → applied via `applyConfigValue` and pending cleared; invalid → error reply and pending **kept**; `/cancel` clears the pending state (silent if none). Plain text with no pending input is ignored, as before. Callback queries from other chats are ignored without even answering them. The pending state is a single in-memory field: it is lost on restart and is not per-chat (fine for a single-operator bot). Since 2026-12-10 there is a second pending mode, `pendingWalletAdd` (armed by the "Watched wallets" button), mutually exclusive with `pendingConfigKey`.
- `/analyze <addr> [chain]` (`:83`): validates args, calls `tokenPerformance.analyze(address, "analyze-command", chain)` and replies with `formatAnalysisTelegramMessage("🔎 Token analysis", analysis)` (address as a `code` entity). If the chain is invalid or the address is missing, replies with `Usage: …`.
- `/track <addr> [hours] [chain]` (`:88`): ambiguous positional parsing of `args[1]` — if it is a valid chain, it is interpreted as chain and `hours` falls back to the default; if not, it is interpreted as hours via `parseTrackHours` (numeric >0, otherwise fallback, `src/token-performance-service.ts:200`). Replies with confirmation + initial analysis using `buildAddressCodeMessage(text, [address, analysis.token.address])` — marks both the entered address and the one normalized by GMGN if they differ.
- `/missed <addr> [chain]` (`:93`): `tokenPerformance.markMissed(...)` and confirmation with full analysis.
- `/label <addr> good|bad|noise [chain]` (`:98`): validates the label with `isTokenLabel` from `token-performance-store`; if invalid, replies with Usage. `tokenPerformance.label(...)` returns no analysis, so the confirmation only says `Saved label <label> for <chain>:<shortAddr>`.
- `/review` (`:103`): `tokenPerformance.formatReviewMessage()` — summary with `code` entities over the top good/risky wallets.
- `/help` (`:108`): list generated from `TELEGRAM_BOT_COMMANDS`, so it never goes out of sync with the registered menu.
- Unknown command: falls through the chained if-else with no reply → silence.

### `code` entities

Telegram requires offsets in **UTF-16 units**, and the code uses `String.prototype.indexOf` (also UTF-16 in JS), so emojis like 🔎/📌/📊 count as 2 units and the offsets remain correct. `findCodeEntities`/`findAddressLineCodeEntities` (`src/telegram-notifier.ts:149-187`) deduplicate values, filter out empty strings, find all occurrences (`indexOf` loop with fromIndex), and sort by offset. If there are no matches, `entities` is omitted from the payload (`{...(entities.length === 0 ? {} : { entities })}`) instead of sending an empty array. **Note**: if two distinct values overlap in the text, the entities overlap and Telegram rejects the request (`400: can't parse entities`) — this does not happen today because only addresses are passed.

## Dependencies and integration

Used by:

- `src/monitor.ts:9-10` (imports `TelegramNotifier`, `TELEGRAM_BOT_COMMANDS`, `TelegramCommandHandler`).
- `src/token-performance-service.ts:8` (imports `buildAddressCodeMessage`, `buildCodeMessage`, `TelegramMessage` to format responses).
- `src/smoke-telegram.ts:2` (manual smoke test of the notifier).

They call:

- Telegram Bot API (`apiBaseUrl`, default `https://api.telegram.org`): `sendMessage`, `setMyCommands`, `getUpdates` — all POST with `content-type: application/json` and retry with backoff (`withRetry`, `HttpRequestError` from `src/retry.js`).
- `TokenPerformanceService` (`src/token-performance-service.ts:20`): `analyze`, `track`, `markMissed`, `label`, `formatReviewMessage`; also pure functions `formatAnalysisMessage`, `formatAnalysisTelegramMessage`, `parseTrackHours`. Handlers do not touch `GmgnClient` directly: all GMGN access goes through the service (`getTokenProfile` internally).
- `src/config.ts`: `AppConfig` (telegram, trending, fastGrowth, monitor, analytics) and guards `isTrendingChain` / `TrendingChain` to validate the chain argument.
- `src/config-overrides.ts`: `ConfigOverridesStore` (`read`/`write`) for the `/config` command (2026-11-27).
- `src/token-performance-store.ts`: only the type-guard `isTokenLabel`.

Typical data flow (`/analyze`): update text → address/chain parsing → `TokenPerformanceService.analyze` → `GmgnClient.getTokenProfile(chain, address)` → score with `analyzeFastGrowthToken` → persistence in the JSON store → `formatAnalysisTelegramMessage` → `sendMessage` to the configured chat.

## Related configuration

Read in `src/config.ts`, consumed by these modules via `AppConfig`:

- `TELEGRAM_BOT_TOKEN` (required, `src/config.ts:95`) — interpolated into the URL as `/bot<token>/…`; never logged (envs are validated without printing secrets).
- `TELEGRAM_CHAT_ID` (required, `src/config.ts:96`) — the only authorized chat; comparison by string.
- `TELEGRAM_API_BASE_URL` (optional, default `https://api.telegram.org`, `src/config.ts:97`) — allows pointing to a compatible proxy API.
- `COMMAND_POLL_INTERVAL_MS` (default 5000, `src/config.ts:101`) — frequency of the command loop in `monitor.ts`.
- `TRENDING_CHAIN` (or `TRENDING_CHAINS`) — default chain for commands when `[chain]` is not passed.
- `DEFAULT_TRACK_HOURS` — hours fallback in `/track`.
- `TOKEN_ANALYTICS_STORE_PATH` — shown in `/status` and in `/track`/`/review` messages.
- `CONFIG_OVERRIDES_STORE_PATH` — JSON file where `/config set` persists overrides (default `data/config-overrides.json`); applied over env config at startup (see spec 01).

## Edge cases and known risks

- **At-most-once with offset**: `advanceOffset` runs before processing, so if a handler fails after the offset was advanced, the command is lost (only the generic `Command failed:` remains if the failure happened during the handler; a network failure between `getUpdates` and processing discards it without notice).
- **`discardPendingUpdates` confirms nothing**: it makes a single `getUpdates()` without offset. If Telegram returns paginated results (internal limit of 100 updates), some updates remain undiscarded. In practice irrelevant for a single-operator bot.
- **`sendMessage` HTTP 4xx retries**: `sendMessage` only throws `HttpRequestError` on `!response.ok`; the JSON body with `ok:false` (e.g., message too long, invalid entities) is **not checked** — unlike `setMyCommands`/`getUpdates`, which do validate `body.ok`. A `200 {ok:false}` response is considered silent success. **Ambiguity**: it looks like an omission, not a deliberate decision.
- **`timeout: 0` + `withRetry`**: if the Telegram API is slow or rate-limits, each command poll can chain retries and shift the loop; there is no request timeout of its own (it depends on the runtime's default fetch timeout).
- **Exact-string authorization**: `String(chat.id) === chatId` — a large numeric `chatId` in `.env` must match textually what Telegram returns; no trim or normalization.
- **UTF-16 offsets**: correct today (the whole pipeline is JS), but fragile if the text is transformed elsewhere (e.g., NFC/NFD does not apply to base58/hex addresses, but does apply to symbols with accents).
- **`/track` with non-numeric hours**: `/track <addr> abc` uses `abc` as hours → `parseTrackHours` silently falls back to the default, and then `abc` is not a chain → chain also defaults; the user receives no notice that their argument was ignored.
