---
module: creator-watch
path: src/creator-watch.ts, src/creator-watch-state-store.ts, src/smoke-creator-watch.ts
updated: 2026-12-11
---

## Purpose

Watches a configured list of Solana creator wallets (`WATCHED_CREATOR_WALLETS`) and alerts within the first minutes of one of them launching a pump.fun token — independent of the GMGN trending scan, because a just-created token has no volume and would never pass fast-growth scoring. When `auto_buy` is on, the same alert triggers the Trojan bot buy flow (spec 07).

GMGN's OpenAPI has no wallet-activity endpoint, so detection is done on-chain: each market poll reads the watched wallets' recent signatures via the configured `SOLANA_RPC_URL` and inspects transactions inside a **time window** for a pump.fun creation signed by the wallet.

The detection target (2026-12-11) is **not** same-second: a launch must be caught within its first 10–20 minutes. That relaxation drives the whole design: instead of anchoring on a signature that must be found inside a small moving page (which silently missed creations on high-frequency wallets — see Gotchas), the watcher scans the last ~25 minutes of history and dedupes what it already inspected.

## Public API

### `src/creator-watch.ts`

- `type CreatorTokenCreation = { wallet: string; tokenAddress: string; signature: string; blockTime: number | null }`.
- `class CreatorWalletWatcher`:
  - `constructor(rpcUrl: string, wallets: string[], stateStore: CreatorWatchStateStore, retryPolicy: RetryPolicy)`.
  - `checkAllWallets(): Promise<CreatorTokenCreation[]>` — one pass per wallet. **Never throws per wallet**: a failing wallet is logged as `[creator-watch] check failed ...` and skipped, so one bad wallet/RPC outage cannot break the market loop.
  - `checkWallet` is private and implements the per-wallet algorithm below.

### `src/creator-watch-state-store.ts`

- `class CreatorWatchStateStore` over `CREATOR_WATCH_STATE_PATH` (default `data/creator-watch-state.json`): `read()` returns `{ wallets: { [address]: { lastSignature: string | null } } }` (missing/corrupt file → empty state); `saveLastSignature(wallet, signature)` reads-modifies-writes with the shared tmp + rename atomic pattern.
- **2026-12-11**: the stored `lastSignature` is **diagnostic only** (liveness signal — the newest signature seen per wallet). Detection no longer anchors on it; dedupe is the watcher's in-memory processed set (below), and repeat protection is the persisted `alertHistory`.

### `src/smoke-creator-watch.ts`

- `yarn smoke:creator-watch` — runs one `checkAllWallets()` pass and prints detections. Reads Solana RPC only: **no Telegram alerts, no buys**. Because detection is window-based, running it right after a real launch prints that launch (dedup only happens later, in the monitor's `alertHistory`).

### Configuration (`AppConfig.creatorWatch`, see spec 01)

| Env var | Default | Notes |
|---|---|---|
| `WATCHED_CREATOR_WALLETS` | — (empty) | Comma-separated Solana addresses. Empty = feature disabled. |
| `SOLANA_RPC_URL` | — | Required when wallets are configured; validated with `readOptionalHttpUrl` (http/https, **full URL kept** — the provider API key lives in the query string, and `readUrl` would strip it). Never echoed in errors and never logged. |
| `CREATOR_WATCH_STATE_PATH` | `data/creator-watch-state.json` | Per-wallet newest-seen-signature state (diagnostic). |
| `CREATOR_WATCH_INTERVAL_MS` | `120000` (2 min, 2026-12-11) | Creator-watch poll cadence, decoupled from `POLL_INTERVAL_MS`. The 25-min detection window makes a slower cadence sufficient and divides RPC credit use; runtime-adjustable only via env + restart. |

Validation: if wallets are set but `SOLANA_RPC_URL` is missing, `loadConfig` throws (key names only, no values). The watcher is constructed in `startMonitor` whenever `SOLANA_RPC_URL` is defined — **even with zero wallets** (2026-12-10) — so wallets added at runtime via `/config` are picked up without a restart: the watcher holds the same `config.creatorWatch.wallets` array reference and re-reads it every poll. The startup message reports the wallet count or "no wallets yet (add one with /config)".

Detection tuning constants (hardcoded in `src/creator-watch.ts`, 2026-12-11): `SIGNATURE_PAGE_LIMIT = 1_000`, `MAX_PAGES_PER_CHECK = 3`, `MAX_TXS_PER_CHECK = 30` per poll per wallet, `CREATION_WINDOW_MS = 25 min` (+2 min clock-skew margin), `PROCESSED_TTL_MS = 60 min`.

### Runtime wallet management (2026-12-10, remove flow 2026-12-11)

The "Watched wallets" button in `/config` lists the watched wallets truncated (`first4...last4`) and accepts a new address as the next chat message (validated with `isSolanaWalletAddress`, deduped). The add is applied in place (live from the next poll) and persisted as `creatorWallets` in `data/config-overrides.json`, appended over the env list at startup. A newly added wallet is picked up by the window scan from the next poll: any creation of the last ~25 minutes **alerts once** (no more silent baseline — see Gotchas). The "Remove wallet" button lists them numbered and removes the chosen entry in place (live from the next poll); the removal persists via a `removedCreatorWallets` deny-list in `data/config-overrides.json`, so the wallet stays removed across restarts even if it is still in `WATCHED_CREATOR_WALLETS`. Re-adding a wallet clears it from the deny-list.

## Internal behavior

### Detection algorithm (`checkWallet`, 2026-12-11 window model)

1. `windowStart = now - CREATION_WINDOW_MS - CLOCK_SKEW_MARGIN_MS`.
2. `getSignaturesInWindow(wallet, windowStart)`: pages `getSignaturesForAddress(wallet, { limit: 1000, before? })` (max `MAX_PAGES_PER_CHECK` pages) and keeps entries whose `blockTime` is inside the window. For a busy wallet (~1000 txs / 30 min) one page already covers the window; paging back only happens when the page's oldest tx is still inside the window.
3. Entries already in the watcher's in-memory `processedSignatures` map (signature → seen-at, TTL `PROCESSED_TTL_MS`) are skipped; entries with `err != null` are marked processed and skipped (failed txs cannot create a token). The rest form `fresh` (newest first).
4. If `fresh` exceeds `MAX_TXS_PER_CHECK = 30`, only the newest 30 are fetched this poll; the rest stay unprocessed and remain in the window for the next poll(s). A `console.warn` says so.
5. Each fresh signature is fetched with `getTransaction(signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 })`. (`getTransaction` with `jsonParsed` returns the same parsed instruction shape as `getParsedTransaction`, which is not supported on Helius and the public Solana RPC — both return `-32601 Method not found`.) On fetch failure the signature is **left unprocessed** (retried next poll while it stays in the window) and the scan continues with the next signature — one bad tx must not blind the check.
6. Successfully fetched signatures are marked processed. `findPumpFunCreationMint` (below) extracts the created mint; hits become `CreatorTokenCreation`s.
7. The newest in-window signature is persisted via `saveLastSignature` (diagnostic liveness signal only).
8. Creations are returned oldest-first.

### Creation detection (`findPumpFunCreationMint`)

Two paths over top-level instructions **and** `meta.innerInstructions`:

1. **Parsed (classic)**: an instruction whose `programId` is the pump.fun program (`6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`), whose parsed `type` is `create` or `createAndBuy`, and whose `parsed.info.user` **equals the watched wallet** (guards against the wallet merely appearing inside someone else's transaction). The created mint is `parsed.info.mint`.
2. **Raw fallback** (2026-12-11, covers newer pump.fun launch flows): pump.fun launches that mint token-2022 tokens with metadata come back **unparsed** (`parsed` undefined), so path 1 never fires. The fallback fires when **all** of these hold: the tx is signed by the watched wallet (`message.accountKeys` signer flag), at least one instruction (top-level or inner) targets the pump.fun program, and a token-2022 `initializeMint2` instruction initializes a mint whose address **ends in `pump`** (all pump.fun mints are PDAs with that suffix). Verified against the real 2026-12-10 launch of `4y9vKs…Upump` by `EGGuvX…` (a v1 tx with raw pump instructions): path 2 detects it, path 1 does not.

### Monitor integration (`src/monitor.ts`)

Runs on its own loop (`creator watch`) at `config.creatorWatch.pollIntervalMs` (`CREATOR_WATCH_INTERVAL_MS`, default 2 min — decoupled from the market loop since 2026-12-11, so creator-watch RPC credits do not scale with the 30s market cadence). Per creation, in order:

1. **Dedup**: `tokenPerformance.getAlertRepeatCount(tokenAddress, "sol")` — if > 0, skip (logged). This uses the persisted `alertHistory` (spec 05), so restarts do not re-alert and therefore do not re-buy (this is what makes the in-memory processed set safe: a re-scanned creation after restart is dropped here).
2. **Enrichment** (best-effort): `gmgn.getTokenProfile("sol", tokenAddress)` for symbol/name/market cap. On failure the alert is still sent without it (logged as `token profile unavailable`).
3. **Alert**: `🎯 Creator wallet alert` Telegram message via `buildAddressCodeMessage` (wallet + token address as `code` entities), including pump.fun platform, optional MCap, and GMGN token + **GMGN wallet profile** (`https://gmgn.ai/sol/address/<wallet>`, 2026-12-11) + Solscan tx links. `recordAlertSent` only after Telegram confirms the send.
4. **Auto buy**: `autoBuyer.maybeBuy(tokenAddress)` — the exact same Trojan flow as spec 07, but **without** the `min_mc`/`max_mc` range check from `maybeAutoBuy` (a new token has a minimal market cap; the operator opted to skip the range for creator alerts). `AUTO_BUY_ENABLED` and `AUTO_BUY_MAX_PER_DAY` are still enforced inside `AutoBuyer`, and `config.autoBuy.creatorEnabled` is checked first (`AUTO_BUY_CREATOR_ENABLED` at boot, runtime-toggleable via `/config creator_buy on|off`; when off the alert is still sent and only the buy is skipped, logged as `reason=creator_buy_disabled`). The `AUTO_BUY_FAST_GROWTH_ENABLED` flag (spec 07) does **not** apply to this path. Outcomes are logged as `[monitor:creator-watch:auto-buy]` and every outcome except `disabled` is reported to the chat as `🤖 Auto-buy (creator alert): <status>`.

## Gotchas

- **No more silent baseline** (2026-12-11): the old model's first check only stored a signature baseline and never alerted on history. The window model alerts on any creation of the last ~25 minutes, **including right after startup or after adding a wallet**. If that is undesirable (e.g. token launched 15 min before you add the wallet), remember the alert still fires once. There is no env knob for this; the old behavior existed because the anchor model could not distinguish "old" from "new" — the window model deliberately can.
- **Cost scales with wallet activity**: the scan fetches every unprocessed tx inside the window (up to 30/poll), not just the newest few. A very busy wallet costs ~1 `getSignaturesForAddress` + ~N `getTransaction` calls per poll (N = new txs in the window). On rate-limited RPCs this can hit throttling; throttled polls fail whole-wallet with only a `console.error` (no Telegram report — see below).
- **`Method not found` on Helius / public RPC** (2026-12-12): the watcher must use `getTransaction` with `encoding: "jsonParsed"`, **not** `getParsedTransaction`. Helius's standard JSON-RPC endpoint and `api.mainnet-beta.solana.com` do not implement `getParsedTransaction` (`-32601 Method not found`); Helius only exposes parsed transactions through its separate Enhanced Transactions REST API. With `getParsedTransaction`, every tx fetch failed silently (console-only) and no creation could ever be detected. Verified against `2MUF4k9w…Xk4gg` (`EGGuvX…` launching TINU, `GNok6N…pump`, a Token-2022 launch caught by the raw fallback).
- **Failures are console-only**: `checkAllWallets` catches per-wallet errors (`check failed`), and per-tx fetch errors are logged and retried next poll, but nothing is reported to Telegram. A persistently failing RPC leaves the watcher silently blind — check the console/logs periodically.
- **In-memory processed set**: restarts re-scan the window (older txs get re-fetched once). Repeat protection is the persisted `alertHistory`, so no double alerts/buys; the extra RPC cost of a re-warm is one-time and capped by `MAX_TXS_PER_CHECK` per poll.
- **v1 transactions** (2026-12-11): the fetch requests `maxSupportedTransactionVersion: 1`; with the previous `0` every v1 tx failed hard and aborted the whole check (`break`), which is one of the reasons the old model froze. If Solana ever ships v2, the same failure mode returns — bump the constant.
- **Raw-pump blind spot**: the fallback only catches creations where the mint is initialized via token-2022 `initializeMint2` in the same tx signed by the wallet. A launch flow with a different program or a different mint initialization would still be missed (none observed).
- A wallet sustaining more new txs than `MAX_TXS_PER_CHECK` per poll can push older in-window txs out of the fetched set; they are only skipped once they leave the window. At ~30 fetches per 30s-poll this tolerates >1 tx/s sustained.
- `SOLANA_RPC_URL` is effectively a credential (API key in the query string). It must never pass through `readUrl` (strips the query), never be logged, and never appear in config error messages.
- Smokes: `yarn smoke:creator-watch` hits the real Solana RPC and writes the diagnostic state — run it on purpose, like the other smokes (spec 06).
