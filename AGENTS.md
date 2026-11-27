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
```

## Project rules

- Secrets live in `.env` and are **never** printed or committed. Config errors include raw env values — do not add sensitive variables without reviewing that handling.
- Do not call real APIs (GMGN/Telegram) unless the user explicitly asks; use static analysis.
- `data/` holds runtime data ignored by git; do not commit its contents.
- Smokes target `dist/`: always `yarn build` before running them.
- Scoring and risk filters run locally on purpose (log observability); do not move them server-side without discussion.

## Known state (do not "fix" without confirmation)

- Runtime state is 100% in-memory: restarting loses snapshots and cooldowns (double alert possible). Exception: `/config` overrides (`min_holders`, `min_mc`) persist in `data/config-overrides.json` and are applied over env config at startup.
- Retry covers HTTP 408/429/5xx and any `TypeError`, which includes code bugs.
- Risk fields absent from the GMGN response do not block a token (`isAboveIfPresent` filters).
- Holder enrichment is best-effort: if it fails, the alert is still sent with a note.
- Repeat-alert history is persisted in the analytics store (`alertHistory`) with TTL (`ALERT_HISTORY_TTL_MS`, default 7 days).
- The backlog in `ARCHITECTURE.md` (tests, persistence, structured logging) is intentional, not ignored debt.
