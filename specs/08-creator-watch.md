---
module: creator-watch
path: src/creator-watch.ts, src/creator-watch-state-store.ts, src/smoke-creator-watch.ts
updated: 2026-12-09
---

## Purpose

Watches a configured list of Solana creator wallets (`WATCHED_CREATOR_WALLETS`) and alerts the moment one of them creates a pump.fun token — independent of the GMGN trending scan, because a just-created token has no volume and would never pass fast-growth scoring. When `auto_buy` is on, the same alert triggers the Trojan bot buy flow (spec 07).

GMGN's OpenAPI has no wallet-activity endpoint, so detection is done on-chain: each market poll reads the watched wallets' recent signatures via the configured `SOLANA_RPC_URL` and inspects new transactions for a pump.fun `create`/`createAndBuy` instruction signed by the wallet.

## Public API

### `src/creator-watch.ts`

- `type CreatorTokenCreation = { wallet: string; tokenAddress: string; signature: string; blockTime: number | null }`.
- `class CreatorWalletWatcher`:
  - `constructor(rpcUrl: string, wallets: string[], stateStore: CreatorWatchStateStore, retryPolicy: RetryPolicy)`.
  - `checkAllWallets(): Promise<CreatorTokenCreation[]>` — one pass per wallet. **Never throws per wallet**: a failing wallet is logged as `[creator-watch] check failed ...` and skipped, so one bad wallet/RPC outage cannot break the market loop.
  - `checkWallet` is private and implements the per-wallet algorithm below.

### `src/creator-watch-state-store.ts`

- `class CreatorWatchStateStore` over `CREATOR_WATCH_STATE_PATH` (default `data/creator-watch-state.json`): `read()` returns `{ wallets: { [address]: { lastSignature: string | null } } }` (missing/corrupt file → empty state); `saveLastSignature(wallet, signature)` reads-modifies-writes with the shared tmp + rename atomic pattern.

### `src/smoke-creator-watch.ts`

- `yarn smoke:creator-watch` — runs one `checkAllWallets()` pass and prints detections. Reads Solana RPC only: **no Telegram alerts, no buys**. Useful to baseline wallets before starting the monitor (the first check never alerts, see Gotchas).

### Configuration (`AppConfig.creatorWatch`, see spec 01)

| Env var | Default | Notes |
|---|---|---|
| `WATCHED_CREATOR_WALLETS` | — (empty) | Comma-separated Solana addresses. Empty = feature disabled. |
| `SOLANA_RPC_URL` | — | Required when wallets are configured; validated with `readOptionalHttpUrl` (http/https, **full URL kept** — the provider API key lives in the query string, and `readUrl` would strip it). Never echoed in errors and never logged. |
| `CREATOR_WATCH_STATE_PATH` | `data/creator-watch-state.json` | Per-wallet last-seen-signature state. |

Validation: if wallets are set but `SOLANA_RPC_URL` is missing, `loadConfig` throws (key names only, no values). The watcher is constructed in `startMonitor` whenever `SOLANA_RPC_URL` is defined — **even with zero wallets** (2026-12-10) — so wallets added at runtime via `/config` are picked up without a restart: the watcher holds the same `config.creatorWatch.wallets` array reference and re-reads it every poll. The startup message reports the wallet count or "no wallets yet (add one with /config)".

### Runtime wallet management (2026-12-10)

The "Watched wallets" button in `/config` lists the watched wallets truncated (`first4...last4`) and accepts a new address as the next chat message (validated with `isSolanaWalletAddress`, deduped). The add is applied in place (live from the next poll) and persisted as `creatorWallets` in `data/config-overrides.json`, appended over the env list at startup. A newly added wallet behaves like any first-seen wallet: the next check **baselines** it, so it never alerts on historical creations. There is no remove flow yet.

## Internal behavior

### Detection algorithm (`checkWallet`)

1. `getSignaturesForAddress(wallet, { limit: 20 })` (newest first) via JSON-RPC over `fetch`, with the shared retry policy (HTTP 408/429/5xx + `TypeError`; RPC-level `{error}` bodies throw immediately after retries are exhausted).
2. **Baseline**: if the store has no `lastSignature` for the wallet, it saves the newest signature and returns no creations — historical transactions never alert. Logged as `[creator-watch] baselined ...`.
3. Otherwise, `fresh` = signatures newer than `lastSignature`, capped at `MAX_SIGNATURES_PER_CHECK = 10` per poll (a warning is logged when the last-seen signature fell off the 20-entry page or when new signatures exceed the cap).
4. Each fresh signature (skipped when `err != null`) is fetched with `getParsedTransaction(signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 })`.
5. `findPumpFunCreationMint` scans top-level instructions **and** `meta.innerInstructions` for an instruction whose `programId` is the pump.fun program (`6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`), whose parsed `type` is `create` or `createAndBuy`, and whose `parsed.info.user` **equals the watched wallet** (guards against the wallet merely appearing inside someone else's transaction). The created mint is `parsed.info.mint`.
6. `lastSignature` advances to the newest signature actually processed. If a transaction fetch fails mid-page (after retries), processing stops there so the unprocessed signatures are re-checked next poll; `lastSignature` is not advanced past the failure point.
7. Creations are returned oldest-first.

### Monitor integration (`src/monitor.ts`)

Runs inside the existing `gmgn market` loop, after the trending profiles and before `refreshTrackedTokens` — one `checkCreatorWallets` pass per `POLL_INTERVAL_MS` tick. Per creation, in order:

1. **Dedup**: `tokenPerformance.getAlertRepeatCount(tokenAddress, "sol")` — if > 0, skip (logged). This uses the persisted `alertHistory` (spec 05), so restarts do not re-alert and therefore do not re-buy.
2. **Enrichment** (best-effort): `gmgn.getTokenProfile("sol", tokenAddress)` for symbol/name/market cap. On failure the alert is still sent without it (logged as `token profile unavailable`).
3. **Alert**: `🎯 Creator wallet alert` Telegram message via `buildAddressCodeMessage` (wallet + token address as `code` entities), including pump.fun platform, optional MCap, and GMGN + Solscan links. `recordAlertSent` only after Telegram confirms the send.
4. **Auto buy**: `autoBuyer.maybeBuy(tokenAddress)` — the exact same Trojan flow as spec 07, but **without** the `min_mc`/`max_mc` range check from `maybeAutoBuy` (a new token has a minimal market cap; the operator opted to skip the range for creator alerts). `AUTO_BUY_ENABLED` and `AUTO_BUY_MAX_PER_DAY` are still enforced inside `AutoBuyer`, and `config.autoBuy.creatorEnabled` is checked first (`AUTO_BUY_CREATOR_ENABLED` at boot, runtime-toggleable via `/config creator_buy on|off`; when off the alert is still sent and only the buy is skipped, logged as `reason=creator_buy_disabled`). The `AUTO_BUY_FAST_GROWTH_ENABLED` flag (spec 07) does **not** apply to this path. Outcomes are logged as `[monitor:creator-watch:auto-buy]` and every outcome except `disabled` is reported to the chat as `🤖 Auto-buy (creator alert): <status>`.

## Gotchas

- **First run baselines silently**: adding a wallet (or deleting `data/creator-watch-state.json`) means the wallet's history is ignored — only creations after the baseline alert. This is deliberate: otherwise the first poll would alert-and-buy every old token the wallet ever created.
- The signature state is an **optimization** (which txs to re-read); repeat protection is the persisted `alertHistory`. Deleting the state file re-reads old signatures but dedup still prevents double alerts within the TTL.
- `parsed.info.user === wallet` is an exact string match. Pump.fun creator fees/tip flows where creation happens through a different signer program would not match (no alert); this has not been observed but is the known blind spot of parsing only `jsonParsed` instructions.
- A wallet that transacts more than 20 times between two polls (or > 10 new signatures in one poll) can have creations fall outside the checked page; the logs warn when this happens.
- `SOLANA_RPC_URL` is effectively a credential (API key in the query string). It must never pass through `readUrl` (strips the query), never be logged, and never appear in config error messages.
- Smokes: `yarn smoke:creator-watch` hits the real Solana RPC and advances the baseline state — run it on purpose, like the other smokes (spec 06).
