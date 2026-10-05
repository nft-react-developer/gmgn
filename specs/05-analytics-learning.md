---
module: token-performance-service + token-performance-store
path: src/token-performance-service.ts, src/token-performance-store.ts
updated: 2026-10-05
---

## Purpose

Local learning subsystem of the bot. Persists in JSON (`data/token-performance.json` by default) the manual and automatic token analyses, periodic snapshots of tracked tokens, false negatives flagged by the user, the good/bad/noise labels the user assigns, and from all of that builds a wallet reputation registry (known good / known bad) used to enrich fast-growth alerts with a "wallet confidence". Serves the Telegram commands `/analyze`, `/track`, `/missed`, `/label` and `/review`.

Responsibility split:

- `token-performance-store.ts` (761 lines): pure persistence layer. Reads/writes the JSON with write serialization, data normalization/migration on load, history trimming, and the entire wallet reputation engine (score, risk tags, confidence). Does not call any external API.
- `token-performance-service.ts` (296 lines): orchestration. Fetches data from GMGN (`getTokenProfile`, `getTokenTopHolders`), applies the diagnostic from `fast-growth-alert.ts`, delegates persistence to the store, and formats Telegram messages (review and individual analyses).

## Public API

### `token-performance-store.ts`

Class `TokenPerformanceStore` (src/token-performance-store.ts:119):

| Method | Signature | Behavior |
|---|---|---|
| `addTrackedToken` | `(address, chain, expiresAt: Date, analysis?: StoredAnalysis) => Promise<void>` | Creates/updates a record in `trackedTokens`. Preserves existing `addedAt` and `label`; if there is an analysis, appends it and adds it to the global history. |
| `recordTrackedAnalysis` | `(address, analysis) => Promise<void>` | Appends the analysis to the tracked token (if it exists) and always to the global `analyses`. |
| `recordMissedToken` | `(address, chain, analysis?) => Promise<void>` | Pushes into `missedTokens` (no dedupe, grows without limit). |
| `setLabel` | `(address, chain, label: TokenLabel) => Promise<void>` | Stores in `labels` (key `chain:address`) and in the tracked record; **always regenerates the entire wallet registry**. |
| `recordAlertWallets` | `(tokenAddress, chain, holders: TokenTopHolder[], observedAt?) => Promise<WalletConfidenceSummary>` | Stores a holders snapshot in `tokenWallets`; regenerates `wallets` only if the token has a label. Returns the confidence scored against the current registry. |
| `scoreWalletConfidence` | `(holders: StoredWalletHolder[]) => Promise<WalletConfidenceSummary>` | One-off scoring without persisting anything. |
| `getPreviousSnapshot` | `(address, chain) => Promise<TokenSnapshot \| undefined>` | Last snapshot of the token (to compare evolution in the diagnostic). |
| `getActiveTrackedTokens` | `(now?) => Promise<TrackedTokenRecord[]>` | Tracked tokens whose `expiresAt` is in the future. |
| `getAlertRepeatCount` | `(address, chain, ttlMs, now?) => Promise<number>` | **Change 2026-10-05.** How many times this `chain:address` alerted within the TTL window (`now - lastAlertAt <= ttlMs`); if the entry expired or does not exist, `0`. `ttlMs <= 0` = never expires. Read-only. |
| `recordAlertSent` | `(address, chain, ttlMs, now?) => Promise<void>` | **Change 2026-10-05.** Increments `alertHistory[chain:address]`. If the previous entry expired according to TTL, resets the counter to 1 (with a new `firstAlertAt`). |
| `readSummary` | `() => Promise<PerformanceStoreData>` | Reads the entire store (used by `/review`). |

Exported functions:

- `toStoredAnalysis(token, diagnostic, snapshot, source, observedAt): StoredAnalysis` (src/token-performance-store.ts:291) — assembles the persisted record from `TrendingToken` + `TokenScanDiagnostic` + `TokenSnapshot`. `wouldAlert` = `rejectionReasons.length === 0`.
- `isTokenLabel(value): value is TokenLabel` (src/token-performance-store.ts:311) — validation used by the Telegram handler.

Exported types (all in src/token-performance-store.ts:11-114):

- `TokenLabel = "good" | "bad" | "noise"`
- `AnalysisSource = "analyze-command" | "track-command" | "track-poll" | "missed-command"`
- `StoredTokenMetrics` — subset of `TrendingToken` metrics with camelCase names; many fields are `string | number` (GMGN returns numeric strings).
- `StoredAnalysis` — `observedAt` ISO, `source`, `token`, `score`, `wouldAlert`, `breakdown` (`TraderScoreBreakdown`), `reasons`, `rejectionReasons`, `snapshot` (`TokenSnapshot`).
- `TrackedTokenRecord` — `addedAt`, `expiresAt`, `label?`, `analyses[]`.
- `MissedTokenRecord` — `markedAt`, `analysis?`.
- `StoredWalletHolder` — top-N holder with `rank` (1-based index assigned locally, src/token-performance-store.ts:339), flexible flags (`transferIn`, `isSuspicious`, etc. as `boolean | string | number`) and `tags` / `makerTokenTags`.
- `TokenWalletSnapshotRecord` — `source` is always `"alert"` today.
- `WalletRegistryEntry` — reputation: `score` 0-100, `confidence: "low"|"medium"|"high"`, counts `tokensSeen/goodTokens/badTokens/noiseTokens`, `lastSeenAt`, sorted `tags`, `avgHolderRank`, `avgSupplyHeld`.
- `PerformanceStoreData` — JSON root: `version: 3` (constant; was `2` until 2026-10-05), `trackedTokens`, `missedTokens`, `labels`, `analyses`, `tokenWallets`, `wallets`, `alertHistory`.
- `AlertHistoryEntry` — **change 2026-10-05**: `count`, `firstAlertAt`, `lastAlertAt` (ISO). Lowercase `chain:address` key. On read, a v2 file without `alertHistory` normalizes to `{}` (no explicit migrator).

### `token-performance-service.ts`

Class `TokenPerformanceService` (src/token-performance-service.ts:20), constructor `(gmgn: GmgnClient, config: AppConfig, store: TokenPerformanceStore)`:

| Method | Behavior |
|---|---|
| `analyze(address, source="analyze-command", chain=config.trending.chain)` | `/analyze`. Diagnoses and saves as a tracked analysis. |
| `track(address, hours=config.analytics.defaultTrackHours, chain)` | `/track`. Computes `expiresAt = now + hours`, diagnoses and saves with an initial analysis. |
| `markMissed(address, chain)` | `/missed`. Diagnoses with source `missed-command` and records it. |
| `label(address, label, chain)` | `/label`. Delegates to `store.setLabel` (returns `void`). |
| `recordAlertWalletIntelligence(token, chain?)` | Per-alert enrichment: top 100 holders with a 2500 ms timeout (src/token-performance-service.ts:18); if it fails, returns an `unknown` summary with `unavailableReason` instead of throwing. **Change 2026-10-05**: its result is no longer shown in the alert, but it is kept because it feeds the wallet learning loop. |
| `getAlertRepeatCount(address, chain)` | **Change 2026-10-05.** Delegates to the store with `config.analytics.alertHistoryTtlMs`. Returns how many active previous alerts the token has (0 = first). |
| `recordAlertSent(address, chain)` | **Change 2026-10-05.** Delegates to the store with the config TTL. The monitor calls it only after Telegram confirms the send. |
| `refreshTrackedTokens()` | Iterates over active tokens and re-analyzes with source `track-poll`; individual failures do not abort the batch. |
| `formatReview()` / `formatReviewMessage()` | `/review`: plain text or `TelegramMessage` with notable addresses. |

Exported functions:

- `formatAnalysisMessage(title, analysis): string` (src/token-performance-service.ts:178) — readable analysis summary (score, breakdown, volume, rejection reasons, GMGN link).
- `formatAnalysisTelegramMessage(title, analysis): TelegramMessage` (src/token-performance-service.ts:196) — same but with the address as `codeValue`.
- `parseTrackHours(value, fallback): number` (src/token-performance-service.ts:200) — parses the hours argument of `/track`; invalid or ≤0 → fallback.

## Internal behavior

### Analysis flow (`buildAnalysis`, src/token-performance-service.ts:95)

1. `gmgn.getTokenProfile(chain, address, interval)` where `interval` comes from that chain's `TrendingProfile` (`config.trending.profiles.find(...) ?? config.trending`, src/token-performance-service.ts:105).
2. `store.getPreviousSnapshot(address, chain)` — the last persisted snapshot is passed as `previous` to `analyzeFastGrowthToken` to measure momentum.
3. `analyzeFastGrowthToken(token, config, previous, now)` produces the diagnostic.
4. `snapshotTrendingToken(token, now)` creates the `TokenSnapshot` (`volumeUsd`, `rank`, `hotLevel`, `seenAt`).
5. `toStoredAnalysis` assembles the record and the store persists it.

**Note:** `analyze` on a non-tracked token only adds to the global `analyses` history; it does not appear in `trackedTokens` (src/token-performance-store.ts:150-153).

### Write serialization

`TokenPerformanceStore.update` (src/token-performance-store.ts:251) chains each mutation after `this.pendingWrite` (a promise queue) and each mutation performs a complete read→mutate→write of the file. Atomic write: `writeFile` to `path + ".tmp"` and then `rename` (src/token-performance-store.ts:283). Reads (`readCurrent`, src/token-performance-store.ts:265) wait for the queue before reading so they never see intermediate state. **Consequence:** concurrent writes → serialized read-modify-write, correct but each mutation re-reads the entire JSON; there is no inter-process lock.

### Normalization / migration on load

`read` applies `normalizeStore` (src/token-performance-store.ts:557) to every JSON read, on every load (it is not a one-shot migration):

- Re-keys `trackedTokens` and `tokenWallets` to lowercase `chain:address`; missing chain → `"sol"`.
- `normalizeLabels` migrates legacy keys without a chain (`"address"`): if the address is known in exactly one chain it uses that one, otherwise it assumes `"sol"` (src/token-performance-store.ts:614-617). **Ambiguity:** a multichain address with a legacy label is assigned to `sol` by default.
- `normalizeAnalysis` fills `token.chain ?? "sol"`.
- If there are `tokenWallets`, it **always regenerates** `wallets` from scratch with `buildWalletRegistry` (src/token-performance-store.ts:570). The persisted `wallets` field is ignored/rebuilt on read.

### Wallet reputation (`buildWalletRegistry`, src/token-performance-store.ts:361)

Full regeneration from scratch on every event:

1. For each snapshot in `tokenWallets`, it is only processed if the token has a label (`good`/`bad`/`noise`); without a label the snapshot contributes nothing.
2. Pool/exchange holders are skipped (`addrType === "2"` or with a non-empty `exchange`, src/token-performance-store.ts:525).
3. Aggregation per wallet (lowercase address key): counts per label, `lastSeenAt` = most recent ISO, accumulated tags (`tags` + `makerTokenTags` + `transfer_in` if the flag + `suspicious` if the flag, all normalized to lowercase, src/token-performance-store.ts:541), rank sums and % of supply.
4. Score (src/token-performance-store.ts:482): base 50; +12 per good token, −10 bad, −4 noise; tag adjustments: `smart_degen` +5, `renowned` +4, `bundler` −8, `dev` −10, `rat_trader` −8, `transfer_in` −5, `suspicious` −10. Clamped 0-100.
5. `confidence`: ≥70 high, ≥55 medium, otherwise low.

### Wallet confidence on an alert (`scoreWalletConfidence`, src/token-performance-store.ts:438)

- Filters pool/exchange; known holders are cross-referenced with the registry.
- If none are known → `score: undefined`, `level: "unknown"`.
- If there are known ones: `score = round(avgScore + knownGood*3 − knownBad*5 − riskyWallets)`, clamped 0-100. Known-good threshold ≥65, known-bad ≤35. `riskyWallets` = holders with tags `bundler|dev|rat_trader|suspicious` or true flags `transfer_in`/`is_suspicious` (src/token-performance-store.ts:529), even if they are not in the registry.

### `/review` summary (`buildReview`, src/token-performance-service.ts:121)

- Active = tracked tokens with `expiresAt` in the future; counts of missed/analyses/wallets/labels.
- Top 5 aggregated rejection reasons over **all** the global analysis history.
- Top 5 good wallets (score ≥65, descending order) and top 5 risky wallets (score ≤35, ascending order) with their addresses as Telegram `codeValues`.

### History limits

- `MAX_ANALYSES_PER_TOKEN = 120` (per tracked token, keeps the most recent, src/token-performance-store.ts:116).
- `MAX_GLOBAL_ANALYSES = 1_000` (global history, same).
- `missedTokens` and `wallets`/`tokenWallets` have **no limit**.

## Dependencies and integration

- **Used by this module:** `GmgnClient` (`getTokenProfile`, `getTokenTopHolder`, `TrendingToken`, `TokenTopHolder`), `fast-growth-alert` (`analyzeFastGrowthToken`, `snapshotTrendingToken`, types `TokenScanDiagnostic`/`TokenSnapshot`/`TraderScoreBreakdown`/`WalletConfidenceSummary`), `config` (`AppConfig`, `TrendingChain`, `isTrendingChain`, `TrendingProfile`), `telegram-notifier` (`buildCodeMessage`, `buildAddressCodeMessage`, `TelegramMessage`), Node `fs/promises` + `path`.
- **Used by:**
  - `src/monitor.ts:29` — instantiates `TokenPerformanceService` with `new TokenPerformanceStore(config.analytics.storePath)`. On each market cycle (`monitor.ts:101`) calls `recordAlertWalletIntelligence` per alert and sends the enriched message; after each cycle (`monitor.ts:53,106`) `refreshTrackedTokens`.
  - `src/telegram-command-handler.ts` — `/analyze` (line 122), `/track` (line 138, uses `parseTrackHours` and `defaultTrackHours`), `/missed` (158), `/label` (167-172, validates with `isTokenLabel`), `/review` (104, `formatReviewMessage`).
- **Data exchanged:** fast-growth alerts arrive as `TrendingToken` with `chain` from the profile; wallet confidence is attached to the alert message. Manual analyses feed `analyses`, whose snapshot serves as `previous` for the next measurement of the same token (momentum).

## Related configuration

Defined in `src/config.ts:104-107` (section `config.analytics`):

- `TOKEN_ANALYTICS_STORE_PATH` → `analytics.storePath`, default `"data/token-performance.json"`. (The `data/` directory is created on demand on every write.)
- `DEFAULT_TRACK_HOURS` → `analytics.defaultTrackHours`, default `6`.

Indirectly consumed: `trending.chain`, `trending.profiles[].interval` (for `getTokenProfile`), `trending.profiles[].chain` (default chain). The wallet enrichment timeout is an internal constant (2500 ms), not configurable via env.

## Edge cases and known risks

- **`missedTokens` grows without limit** (pure push, src/token-performance-store.ts:166); the JSON can inflate over time. Only `analyses` and per-token `analyses` are trimmed.
- **Full read-modify-write per mutation** with a re-read of the JSON each time: many labels/analyses in a row = O(n²) in I/O, and the global history trim silently loses old data without warning.
- **Ambiguous legacy snapshot:** `getPreviousSnapshot`, when there is no tracked record, searches the global history for the last analysis whose address matches (lowercase) and whose chain is the requested one or, if the analysis had no chain, assumes `"sol"` (src/token-performance-store.ts:236-239). A multichain address may return the snapshot of another chain.
- **Silent "unknown" confidence:** if `getTokenTopHolders` fails or exceeds 2500 ms, the alert still goes out with `unavailableReason`; confidence scoring never blocks nor marks the alert as risky.
- **Confidence score can saturate:** `avg + good*3 − bad*5 − risky` with a single very good known holder and many `riskyWallets` can end at 0; the "high" level (≥70) requires the average to be high — an excellent known holder in a top-100 with many bundlers rarely yields high.
- **`toBoolean` is permissive** (`true`, `1`, `"1"`, `"true"`, src/token-performance-store.ts:713): odd numeric/string flags from the API are interpreted as true if they arrive in those formats; any other value (e.g. `"0"`, `"yes"`) is false.
- **Conditional wallet regeneration:** `recordAlertWallets` only rebuilds the registry if the token has a label (src/token-performance-store.ts:212); but `normalizeStore` always rebuilds it whenever `tokenWallets` is non-empty, so after any read the registry reflects the current label state. Consistent, but the method's guard is redundant in practice.
- **Note:** `version: 3` (was `2`) exists in the schema but there is no version migrator; the code only normalizes fields, with no version branches. A v2 file reads fine because `alertHistory` normalizes to `{}` when missing.
