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
```

## Project rules

- Secrets live in `.env` and are **never** printed or committed. Config errors include raw env values — do not add sensitive variables without reviewing that handling. `TG_USER_SESSION` is a full-access credential to the operator's Telegram account: it is read with a trim-only helper so no validator can echo it; keep it that way.
- Do not call real APIs (GMGN/Telegram) unless the user explicitly asks; use static analysis. This includes the userbot (`teleproto`): never connect, send, or click from tests/analysis.
- `data/` holds runtime data ignored by git; do not commit its contents.
- Smokes target `dist/`: always `yarn build` before running them.
- Scoring and risk filters run locally on purpose (log observability); do not move them server-side without discussion.
- Auto buy executes **real buys** with the operator's Trojan wallet. Keep `AUTO_BUY_ENABLED=false` as the default and never bypass the daily limit (`AUTO_BUY_MAX_PER_DAY`).

## Known state (do not "fix" without confirmation)

- Runtime state is 100% in-memory: restarting loses snapshots and cooldowns (double alert possible). Exceptions: `/config` overrides (`min_holders`, `min_mc`, `auto_buy`) persist in `data/config-overrides.json` and are applied over env config at startup, and the auto-buy daily counter persists in `data/auto-buy-state.json` (UTC days) so restarts cannot reset the buy limit. The counter can still be reset manually from Telegram (`/config reset_buys` or the "Reset buys today" button) — that is an intentional operator action, not a bug.
- Retry covers HTTP 408/429/5xx and any `TypeError`, which includes code bugs.
- Risk fields absent from the GMGN response do not block a token (`isAboveIfPresent` filters).
- Holder enrichment is best-effort: if it fails, the alert is still sent with a note.
- Repeat-alert history is persisted in the analytics store (`alertHistory`) with TTL (`ALERT_HISTORY_TTL_MS`, default 7 days).
- Auto buy triggers only on first-time `sol` alerts (never on `(+N)` repeats), matches Trojan buttons by normalized text (`0.3 SOL`), and polls for bot replies instead of using event handlers.
- The backlog in `ARCHITECTURE.md` (tests, persistence, structured logging) is intentional, not ignored debt.
