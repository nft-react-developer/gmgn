---
module: auto-buy
path: src/auto-buyer.ts, src/auto-buy-state-store.ts
updated: 2026-12-11
---

## Purpose

Executes **real buys** on the "Trojan on Solana" Telegram bot (@trojan since the 2026-12 rebrand, previously @solana_trojanbot) when a first-time fast-growth alert fires on the `sol` chain. Telegram's Bot API does not allow bot-to-bot messages, so this module acts as a **userbot**: it connects with the operator's personal account via MTProto (`teleproto`, a maintained GramJS fork) and interacts with the Trojan bot exactly like a human would: send the token contract address (CA), wait for the summary message with the inline keyboard, and click the fixed amount button matching the configured amount (e.g. `0.3`). Clicking the button executes the buy directly.

The whole feature is gated behind `auto_buy`, **default off**, toggleable at runtime with `/config auto_buy on|off` (persisted in `data/config-overrides.json` like `min_holders`/`min_mc`).

## Public API

### `src/auto-buyer.ts`

- `type AutoBuyStatus = "bought" | "disabled" | "limit_reached" | "failed"`.
- `type AutoBuyOutcome = { status: AutoBuyStatus; detail: string }`.
- `class AutoBuyer`:
  - `constructor(config: AutoBuyConfig, stateStore: AutoBuyStateStore)` — everything by injection.
  - `maybeBuy(tokenAddress: string): Promise<AutoBuyOutcome>` — **never throws**; all errors are captured into `{ status: "failed", detail }`. Calls are serialized through an internal promise queue so two alerts never interact with the Trojan bot at the same time.
- `findAmountButton(message: CustomMessage, amountSol: number): MessageButton | undefined` — exported for the smoke test. Normalizes button text (`toLowerCase` + strip everything except `[a-z0-9.]`) and compares against the bare amount (`String(amountSol)` normalized the same way), so decorated variants like `🪙 0.1 ✏️` match `0.1`. Since the 2026-12-11 Trojan UI update the buttons are bare amounts (`0.3`, `0.5`, `1`); `1` and `0.1` stay distinct after normalization (`1` vs `01`).

### `src/auto-buy-state-store.ts`

- `class AutoBuyStateStore` over `AUTO_BUY_STATE_PATH` (default `data/auto-buy-state.json`):
  - `readToday(now?): Promise<{ day: string; count: number }>` — returns `{ day: today, count: 0 }` if the file is missing or holds a different UTC day (`YYYY-MM-DD` via `toDayKey`).
  - `incrementToday(now?): Promise<state>` — atomic write (tmp + rename, same pattern as `ConfigOverridesStore`).
  - `resetToday(now?): Promise<state>` (2026-12-04) — writes `{ day: today, count: 0 }` with the same atomic write; backs the `/config reset_buys` command and the "Reset buys today" button (see spec 04). Single-tap, no confirmation: it re-enables buying immediately because `AutoBuyer` re-reads the file on every buy.
- The daily counter is **persisted on purpose**: with the default limit of 1 buy/day, an in-memory counter would reset on every restart and defeat the safety limit. The rest of the buyer state (queue, MTProto client) is in-memory. The store instance is shared between `AutoBuyer` and `TelegramCommandHandler` (wired in `startMonitor`).

### Configuration (`AppConfig.autoBuy`, see spec 01)

| Env var | Default | Notes |
|---|---|---|
| `AUTO_BUY_ENABLED` | `false` | Overridable at runtime via `/config auto_buy on\|off`. |
| `AUTO_BUY_FAST_GROWTH_ENABLED` | `true` | Whether fast-growth alerts trigger buys. `false` = buy only on creator wallet alerts (2026-12-09); creator alerts ignore this flag and buy whenever `auto_buy` is on. Overridable at runtime via `/config fast_growth_buy on\|off`. Both paths share `AUTO_BUY_MAX_PER_DAY`. |
| `AUTO_BUY_CREATOR_ENABLED` | `true` (2026-12-09) | Whether creator wallet alerts trigger buys (see spec 08). `false` keeps the alerts but skips the buy. Overridable at runtime via `/config creator_buy on\|off`. |
| `AUTO_BUY_BOT_USERNAME` | `trojan` (2026-12-11; was `solana_trojanbot`) | Target bot, without `@`. |
| `AUTO_BUY_AMOUNT_SOL` | `0.3` | Must be > 0. Must match a fixed amount button Trojan actually shows (`0.3`, `0.5`, `1`); custom values only exist as a button after being set manually via the `X` prompt in the Trojan chat, so anything else fails with `failed` and the log shows the observed labels. Overridable at runtime via `/config set amount_sol <n>` or the "Set buy amount" button. |
| `AUTO_BUY_MAX_PER_DAY` | `1` | `0` blocks every buy. Counts only executed clicks. Overridable at runtime via `/config set max_buys_day <n>` or the "Set max buys/day" button. The counter itself can be reset for today via `/config reset_buys` or the "Reset buys today (n/max)" button. |
| `AUTO_BUY_MAX_MC_USD` | `700000` | Max token market cap eligible for auto buy; `0` = no max. Overridable via `/config set max_mc` or the "Set max MC (buy)" button (compact input: `750k`, `1M`). |
| `AUTO_BUY_RESPONSE_TIMEOUT_MS` | `30000` | Wait for the summary message (1s–300s). |
| `AUTO_BUY_STATE_PATH` | `data/auto-buy-state.json` | Daily counter file. |
| `TG_API_ID` / `TG_API_HASH` | — | From https://my.telegram.org. Required only when enabled. |
| `TG_USER_SESSION` | — | String session from `yarn smoke:userbot-login`. **Full account credential: never log or commit.** |

Validation: the TG keys are **not** in `requiredKeys` (the monitor must boot with auto buy off). `startMonitor` calls `getMissingAutoBuyKeys()` and fails fast — key names only, never values — if `enabled=true` with missing keys. `TG_API_ID` is parsed without echoing the raw value; the session is read with a plain trim.

## Internal behavior

### Trigger (monitor integration)

In `collectMonitoringSnapshot` (`src/monitor.ts`), after the alert message is sent, `maybeAutoBuy` runs with these guards, in order: `config.autoBuy.fastGrowthEnabled` (2026-12-09; `AUTO_BUY_FAST_GROWTH_ENABLED` at boot, runtime-toggleable via `/config fast_growth_buy on|off` — when `false` fast-growth alerts never buy; creator wallet alerts are unaffected, see spec 08), `chain === "sol"`, `repeatCount` 0/undefined (first-time alerts only; repeats `(+N)` never buy), `marketCapUsd >= fastGrowth.minMarketCapUsd` (when the min is > 0; same `min_mc` the alerts use), and `marketCapUsd <= autoBuy.maxMarketCapUsd` (when the max is > 0). MC-guard skips are logged as `[monitor:auto-buy] skipped ... reason=min_mc|max_mc` and are not reported to the chat. The `auto_buy` enabled flag itself is enforced inside `AutoBuyer.maybeBuy` (`disabled` outcome, also not reported). Its own try/catch + `[monitor:auto-buy]` log line keep buyer failures from breaking the market loop. Every outcome except `disabled` is also reported to the Telegram chat as `🤖 Auto-buy: <status>`.

### Buy flow (`AutoBuyer.buy`)

1. Daily limit check via `AutoBuyStateStore.readToday()`; `count >= maxPerDay` → `limit_reached`.
2. `ensureClient()`: lazily builds `new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 3 })` on first use (so `/config auto_buy on` works without restart), sets `LogLevel.WARN`, and connects if `client.connected !== true`.
3. `client.sendMessage(botUsername, { message: tokenAddress })` — the CA as a plain message.
4. `waitForBotMessage`: polls `getMessages(botUsername, { limit: 10 })` every 2s until `responseTimeoutMs`, looking for a message with `id > sentMessage.id` that contains the matching amount button (`findAmountButton`). No event handlers — polling keeps the interaction self-contained and avoids update-state issues across reconnects. Timeout → `failed`, and the detail includes the button labels seen in the last 5 messages (to diagnose Trojan text changes).
5. `button.click({})` on the matched `MessageButton` (inline callback button → `messages.GetBotCallbackAnswer`). This is the point of no return: the click executes the real buy.
6. The daily counter is incremented **only after a successful click**.
7. Waits up to 15s for any newer message from the bot as confirmation and includes a 200-char single-line excerpt in the outcome detail (Trojan sometimes edits instead of sending; then the detail says "no confirmation message").

## Gotchas

- **Real money**: the amount-button click buys instantly with the Trojan wallet — there is no second confirmation step in Trojan's flow.
- `TG_USER_SESSION` grants full access to the Telegram account. It is read with `readOptionalSecret` (trim only) so no config validator can echo it into an error message. Keep it out of logs and git.
- Button matching is text-based: `findAmountButton` matches the bare amount after normalization (2026-12-11 UI: `0.3`/`0.5`/`1`, or a previously set custom value shown as `🪙 0.1 ✏️`). If Trojan renames its buttons, every buy fails with `failed` and the log shows the observed labels — adjust the matcher accordingly.
- Userbot automation can trip Telegram anti-spam; the default volume (≤1 buy/day) makes this unlikely, but raising `AUTO_BUY_MAX_PER_DAY` increases the risk.
- The daily counter uses **UTC** days (`toISOString().slice(0, 10)`), not local time.
- `teleproto` pulls `node-localstorage` but `StringSession` keeps everything in memory — nothing is written outside `AUTO_BUY_STATE_PATH`.
- Smokes: `yarn smoke:userbot-login` (interactive phone + code + 2FA login, prints the session string) and `yarn smoke:auto-buy <address> [--click]` (sends a CA, prints the summary and detected buttons; only clicks with the explicit `--click` flag). Both hit real Telegram — run them only on purpose (see spec 06).
