# GMGN Monitor Bot — Agent Guide

TypeScript/Node (ESM) monitoring bot that polls GMGN trending, scores fast-growth candidates with a 4-bucket model, and alerts via Telegram. No framework, no `axios`, no `dotenv` (Node loads `.env` via `--env-file`). No automated tests: validation is via smoke tests.

## Before touching code

1. Read the root docs: `README.md` (setup/config/commands), `ARCHITECTURE.md` (flow and components), `PRODUCT.md` (scope and risks).
2. Read the spec for the module you are changing in `specs/` (index at `specs/README.md`). Specs document APIs, internal behavior, and gotchas verified against the code. Specs are written in English.
3. If your change alters behavior, update the module's spec in the same change.

## Commands

```bash
yarn run check   # typecheck (tsc --noEmit)
yarn build       # compiles to dist/ (smoke tests run against dist/)
yarn dev         # tsx watch src/main.ts
yarn smoke:telegram        # requires prior build; sends a real message to the chat
yarn smoke:gmgn-trending   # requires prior build
yarn smoke:userbot-login   # interactive MTProto login; prints TG_USER_SESSION
yarn smoke:auto-buy        # sends a real CA to the Trojan bot; --click does a REAL buy
yarn smoke:creator-watch   # requires prior build; reads Solana RPC only, no alerts/buys
```

## Project rules

- Secrets live in `.env` and are **never** printed or committed. Config errors include raw env values — do not add sensitive variables without reviewing that handling. `TG_USER_SESSION` is a full-access credential to the operator's Telegram account: it is read with a trim-only helper so no validator can echo it; keep it that way. `SOLANA_RPC_URL` carries the provider API key in its query string: it is read with `readOptionalHttpUrl`, which validates without echoing the value and keeps the full URL (do NOT route it through `readUrl`, which strips the query string).
- Do not call real APIs (GMGN/Telegram) unless the user explicitly asks; use static analysis. This includes the userbot (`teleproto`): never connect, send, or click from tests/analysis.
- `data/` holds runtime data ignored by git; do not commit its contents.
- Smokes target `dist/`: always `yarn build` before running them.
- Scoring and risk filters run locally on purpose (log observability); do not move them server-side without discussion.
- Auto buy executes **real buys** with the operator's Trojan wallet. Keep `AUTO_BUY_ENABLED=false` as the default and never bypass the daily limit (`AUTO_BUY_MAX_PER_DAY`).

## Known state (do not "fix" without confirmation)

- Runtime state is 100% in-memory: restarting loses snapshots and cooldowns (double alert possible). Exceptions: `/config` overrides (`min_holders`, `min_mc`, `auto_buy`, `fast_growth_buy`, `creator_buy`, `max_buys_day`, `max_mc`) persist in `data/config-overrides.json` and are applied over env config at startup, and the auto-buy daily counter persists in `data/auto-buy-state.json` (UTC days) so restarts cannot reset the buy limit. The counter can still be reset manually from Telegram (`/config reset_buys` or the "Reset buys today" button) — that is an intentional operator action, not a bug.
- Retry covers HTTP 408/429/5xx and any `TypeError`, which includes code bugs.
- Risk fields absent from the GMGN response do not block a token (`isAboveIfPresent` filters).
- Holder enrichment is best-effort: if it fails, the alert is still sent with a note.
- Repeat-alert history is persisted in the analytics store (`alertHistory`) with TTL (`ALERT_HISTORY_TTL_MS`, default 7 days).
- Auto buy triggers only on first-time `sol` alerts (never on `(+N)` repeats), and polls for bot replies instead of using event handlers. Since the 2026-12-11 Trojan rebrand (@solana_trojanbot → @trojan, default `AUTO_BUY_BOT_USERNAME=trojan`) the buy clicks the configured fixed-amount button in the token summary (new UI: `0.3`, `0.5`, `1`; `AUTO_BUY_AMOUNT_SOL` must match one of them — a custom value only exists as a button after being set manually via the `X` prompt in the Trojan chat). The amount is runtime-adjustable via `/config set amount_sol <n>` (persisted override over `AUTO_BUY_AMOUNT_SOL`). Fast-growth auto buy is additionally gated by `AUTO_BUY_FAST_GROWTH_ENABLED` (default on; operator runs it off to buy only on creator wallet alerts) and creator alerts by `AUTO_BUY_CREATOR_ENABLED` (default on) — both runtime-toggleable via `/config fast_growth_buy on|off` and `/config creator_buy on|off`, independent of the master `auto_buy`. Both paths share the `AUTO_BUY_MAX_PER_DAY` counter.
- Creator wallet watch (window model since 2026-12-11): runs on its own loop every `CREATOR_WATCH_INTERVAL_MS` (default 2 min, decoupled from the 30s market loop to save RPC credits) and scans the last ~25 minutes of each watched wallet's signatures (paged, up to 3×1000), inspecting up to 30 unprocessed txs per pass, so a launch is detected within its first minutes (target: 10-20 min), even on high-frequency wallets. Detection: parsed pump.fun `create`/`createAndBuy` with `info.user === wallet`, plus a raw fallback for newer launch flows (tx signed by the wallet + pump program instruction + token-2022 `initializeMint2` of a mint ending in `pump`) — the old signature-anchor model silently missed creations on busy wallets and broke on v1 txs. Dedupe is an in-memory processed-set (re-scan after restart is dropped by the persisted `alertHistory`, so no double alerts/buys); `data/creator-watch-state.json` now stores only a diagnostic newest-seen signature. Note: creations up to ~25 minutes old DO alert (no silent baseline) — including right after adding a wallet. Creator alerts bypass fast-growth scoring entirely, and their auto-buy intentionally skips the min/max market cap range check (a new token has minimal mcap) while still honoring `AUTO_BUY_ENABLED` and `AUTO_BUY_MAX_PER_DAY`. Watcher failures are console-only (nothing reported to Telegram). The watcher is built whenever `SOLANA_RPC_URL` exists, even with zero wallets, so runtime adds/removes need no restart.
- The backlog in `ARCHITECTURE.md` (tests, persistence, structured logging) is intentional, not ignored debt.
