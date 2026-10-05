import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  TokenScanDiagnostic,
  TokenSnapshot,
  TraderScoreBreakdown,
  WalletConfidenceSummary,
} from "./fast-growth-alert.js";
import type { TokenTopHolder, TrendingToken } from "./gmgn-client.js";

export type TokenLabel = "good" | "bad" | "noise";
export type AnalysisSource = "analyze-command" | "track-command" | "track-poll" | "missed-command";

export type StoredTokenMetrics = {
  address: string;
  chain?: string;
  symbol?: string;
  name?: string;
  platform?: string;
  rank?: string | number;
  price?: string | number;
  volume?: string | number;
  liquidity?: string | number;
  marketCap?: string | number;
  swaps?: string | number;
  holders?: string | number;
  rugRatio?: string | number;
  bundlerRate?: string | number;
  insiderRate?: string | number;
  top10HolderRate?: string | number;
};

export type StoredAnalysis = {
  observedAt: string;
  source: AnalysisSource;
  token: StoredTokenMetrics;
  score: number;
  wouldAlert: boolean;
  breakdown: TraderScoreBreakdown;
  reasons: string[];
  rejectionReasons: string[];
  snapshot: TokenSnapshot;
};

export type TrackedTokenRecord = {
  address: string;
  chain: string;
  addedAt: string;
  expiresAt: string;
  label?: TokenLabel;
  analyses: StoredAnalysis[];
};

export type MissedTokenRecord = {
  address: string;
  chain: string;
  markedAt: string;
  analysis?: StoredAnalysis;
};

export type StoredWalletHolder = {
  address: string;
  rank: number;
  accountAddress?: string;
  addrType?: number | string;
  exchange?: string;
  walletTag?: string;
  amountCur?: number | string;
  usdValue?: number | string;
  amountPercentage?: number | string;
  buyVolumeCur?: number | string;
  sellVolumeCur?: number | string;
  profit?: number | string;
  realizedProfit?: number | string;
  unrealizedProfit?: number | string;
  transferIn?: boolean | string | number;
  isNew?: boolean | string | number;
  isSuspicious?: boolean | string | number;
  isOnCurve?: boolean | string | number;
  tags: string[];
  makerTokenTags: string[];
};

export type TokenWalletSnapshotRecord = {
  address: string;
  chain: string;
  observedAt: string;
  source: "alert";
  holders: StoredWalletHolder[];
};

export type WalletRegistryEntry = {
  address: string;
  score: number;
  confidence: "low" | "medium" | "high";
  tokensSeen: number;
  goodTokens: number;
  badTokens: number;
  noiseTokens: number;
  lastSeenAt: string;
  tags: string[];
  avgHolderRank: number;
  avgSupplyHeld: number;
};

export type AlertHistoryEntry = {
  count: number;
  firstAlertAt: string;
  lastAlertAt: string;
};

export type PerformanceStoreData = {
  version: 3;
  trackedTokens: Record<string, TrackedTokenRecord>;
  missedTokens: MissedTokenRecord[];
  labels: Record<string, TokenLabel>;
  analyses: StoredAnalysis[];
  tokenWallets: Record<string, TokenWalletSnapshotRecord>;
  wallets: Record<string, WalletRegistryEntry>;
  alertHistory: Record<string, AlertHistoryEntry>;
};

const MAX_ANALYSES_PER_TOKEN = 120;
const MAX_GLOBAL_ANALYSES = 1_000;

export class TokenPerformanceStore {
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async addTrackedToken(address: string, chain: string, expiresAt: Date, analysis?: StoredAnalysis): Promise<void> {
    await this.update((data) => {
      const key = normalizeTokenKey(address, chain);
      const existing = data.trackedTokens[key];
      const analyses = analysis === undefined ? existing?.analyses ?? [] : trimAnalyses([...(existing?.analyses ?? []), analysis]);

      data.trackedTokens[key] = {
        address,
        chain,
        addedAt: existing?.addedAt ?? new Date().toISOString(),
        expiresAt: expiresAt.toISOString(),
        ...(existing?.label === undefined ? {} : { label: existing.label }),
        analyses,
      };

      if (analysis !== undefined) {
        data.analyses = trimGlobalAnalyses([...data.analyses, analysis]);
      }
    });
  }

  async recordTrackedAnalysis(address: string, analysis: StoredAnalysis): Promise<void> {
    await this.update((data) => {
      const key = normalizeTokenKey(address, analysis.token.chain);
      const tracked = data.trackedTokens[key];

      if (tracked === undefined) {
        data.analyses = trimGlobalAnalyses([...data.analyses, analysis]);
        return;
      }

      data.trackedTokens[key] = {
        ...tracked,
        chain: analysis.token.chain ?? tracked.chain,
        analyses: trimAnalyses([...tracked.analyses, analysis]),
      };
      data.analyses = trimGlobalAnalyses([...data.analyses, analysis]);
    });
  }

  async recordMissedToken(address: string, chain: string, analysis?: StoredAnalysis): Promise<void> {
    await this.update((data) => {
      data.missedTokens.push({
        address,
        chain,
        markedAt: new Date().toISOString(),
        ...(analysis === undefined ? {} : { analysis }),
      });

      if (analysis !== undefined) {
        data.analyses = trimGlobalAnalyses([...data.analyses, analysis]);
      }
    });
  }

  async setLabel(address: string, chain: string, label: TokenLabel): Promise<void> {
    await this.update((data) => {
      const key = normalizeTokenKey(address, chain);
      data.labels[key] = label;

      const tracked = data.trackedTokens[key];
      if (tracked !== undefined) {
        data.trackedTokens[key] = { ...tracked, label };
      }

      data.wallets = buildWalletRegistry(data);
    });
  }

  async recordAlertWallets(
    tokenAddress: string,
    chain: string,
    holders: TokenTopHolder[],
    observedAt = new Date(),
  ): Promise<WalletConfidenceSummary> {
    const storedHolders = holders.map(toStoredWalletHolder);

    await this.update((data) => {
      const key = normalizeTokenKey(tokenAddress, chain);

      data.tokenWallets[key] = {
        address: tokenAddress,
        chain,
        observedAt: observedAt.toISOString(),
        source: "alert",
        holders: storedHolders,
      };

      if (data.labels[key] !== undefined) {
        data.wallets = buildWalletRegistry(data);
      }
    });

    return this.scoreWalletConfidence(storedHolders);
  }

  async scoreWalletConfidence(holders: StoredWalletHolder[]): Promise<WalletConfidenceSummary> {
    const data = await this.readCurrent();
    return scoreWalletConfidence(holders, data.wallets);
  }

  async getPreviousSnapshot(address: string, chain: string): Promise<TokenSnapshot | undefined> {
    const data = await this.readCurrent();
    const key = normalizeTokenKey(address, chain);
    const legacyKey = normalizeAddress(address);
    const tracked = data.trackedTokens[key];
    const latestTracked = tracked?.analyses.at(-1)?.snapshot;

    if (latestTracked !== undefined) {
      return latestTracked;
    }

    return [...data.analyses].reverse().find((analysis) =>
      normalizeAddress(analysis.token.address) === legacyKey &&
      (analysis.token.chain === undefined ? chain === "sol" : analysis.token.chain === chain)
    )?.snapshot;
  }

  async getActiveTrackedTokens(now = new Date()): Promise<TrackedTokenRecord[]> {
    const data = await this.readCurrent();
    return Object.values(data.trackedTokens).filter((token) => new Date(token.expiresAt).getTime() > now.getTime());
  }

  async getAlertRepeatCount(address: string, chain: string, ttlMs: number, now = Date.now()): Promise<number> {
    const data = await this.readCurrent();
    const entry = data.alertHistory[normalizeTokenKey(address, chain)];
    return isAlertEntryActive(entry, ttlMs, now) ? entry.count : 0;
  }

  async recordAlertSent(address: string, chain: string, ttlMs: number, now = Date.now()): Promise<void> {
    await this.update((data) => {
      const key = normalizeTokenKey(address, chain);
      const existing = data.alertHistory[key];
      const count = isAlertEntryActive(existing, ttlMs, now) ? existing.count : 0;

      data.alertHistory[key] = {
        count: count + 1,
        firstAlertAt: count === 0 || existing === undefined ? new Date(now).toISOString() : existing.firstAlertAt,
        lastAlertAt: new Date(now).toISOString(),
      };
    });
  }

  async readSummary(): Promise<PerformanceStoreData> {
    return this.readCurrent();
  }

  private async update(mutator: (data: PerformanceStoreData) => void): Promise<void> {
    const write = this.pendingWrite.then(async () => {
      const data = await this.read();
      mutator(data);
      await this.write(data);
    });

    this.pendingWrite = write.then(
      () => undefined,
      () => undefined,
    );
    await write;
  }

  private async readCurrent(): Promise<PerformanceStoreData> {
    await this.pendingWrite;
    return this.read();
  }

  private async read(): Promise<PerformanceStoreData> {
    try {
      const raw = await readFile(this.path, "utf8");
      return normalizeStore(JSON.parse(raw) as Partial<PerformanceStoreData>);
    } catch (error) {
      if (isMissingFile(error)) {
        return emptyStore();
      }

      throw error;
    }
  }

  private async write(data: PerformanceStoreData): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmpPath = `${this.path}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.path);
  }
}

export function toStoredAnalysis(
  token: TrendingToken,
  diagnostic: TokenScanDiagnostic,
  snapshot: TokenSnapshot,
  source: AnalysisSource,
  observedAt: Date,
): StoredAnalysis {
  return {
    observedAt: observedAt.toISOString(),
    source,
    token: toStoredTokenMetrics(token),
    score: diagnostic.score,
    wouldAlert: diagnostic.rejectionReasons.length === 0,
    breakdown: diagnostic.breakdown,
    reasons: diagnostic.reasons,
    rejectionReasons: diagnostic.rejectionReasons,
    snapshot,
  };
}

export function isTokenLabel(value: string | undefined): value is TokenLabel {
  return value === "good" || value === "bad" || value === "noise";
}

function toStoredTokenMetrics(token: TrendingToken): StoredTokenMetrics {
  const metrics: StoredTokenMetrics = { address: token.address };
  addIfPresent(metrics, "chain", token.chain);
  addIfPresent(metrics, "symbol", token.symbol);
  addIfPresent(metrics, "name", token.name);
  addIfPresent(metrics, "platform", formatLaunchpadPlatforms(token.launchpad_platform));
  addIfPresent(metrics, "rank", token.rank);
  addIfPresent(metrics, "price", token.price);
  addIfPresent(metrics, "volume", token.volume);
  addIfPresent(metrics, "liquidity", token.liquidity);
  addIfPresent(metrics, "marketCap", token.market_cap);
  addIfPresent(metrics, "swaps", token.swaps);
  addIfPresent(metrics, "holders", token.holder_count);
  addIfPresent(metrics, "rugRatio", token.rug_ratio);
  addIfPresent(metrics, "bundlerRate", token.bundler_rate);
  addIfPresent(metrics, "insiderRate", token.rat_trader_amount_rate);
  addIfPresent(metrics, "top10HolderRate", token.top_10_holder_rate);

  return metrics;
}

function toStoredWalletHolder(holder: TokenTopHolder, index: number): StoredWalletHolder {
  return {
    address: holder.address,
    rank: index + 1,
    tags: holder.tags ?? [],
    makerTokenTags: holder.maker_token_tags ?? [],
    ...(holder.account_address === undefined ? {} : { accountAddress: holder.account_address }),
    ...(holder.addr_type === undefined ? {} : { addrType: holder.addr_type }),
    ...(holder.exchange === undefined ? {} : { exchange: holder.exchange }),
    ...(holder.wallet_tag_v2 === undefined ? {} : { walletTag: holder.wallet_tag_v2 }),
    ...(holder.amount_cur === undefined ? {} : { amountCur: holder.amount_cur }),
    ...(holder.usd_value === undefined ? {} : { usdValue: holder.usd_value }),
    ...(holder.amount_percentage === undefined ? {} : { amountPercentage: holder.amount_percentage }),
    ...(holder.buy_volume_cur === undefined ? {} : { buyVolumeCur: holder.buy_volume_cur }),
    ...(holder.sell_volume_cur === undefined ? {} : { sellVolumeCur: holder.sell_volume_cur }),
    ...(holder.profit === undefined ? {} : { profit: holder.profit }),
    ...(holder.realized_profit === undefined ? {} : { realizedProfit: holder.realized_profit }),
    ...(holder.unrealized_profit === undefined ? {} : { unrealizedProfit: holder.unrealized_profit }),
    ...(holder.transfer_in === undefined ? {} : { transferIn: holder.transfer_in }),
    ...(holder.is_new === undefined ? {} : { isNew: holder.is_new }),
    ...(holder.is_suspicious === undefined ? {} : { isSuspicious: holder.is_suspicious }),
    ...(holder.is_on_curve === undefined ? {} : { isOnCurve: holder.is_on_curve }),
  };
}

function buildWalletRegistry(data: PerformanceStoreData): Record<string, WalletRegistryEntry> {
  const builders = new Map<string, {
    address: string;
    tokensSeen: number;
    goodTokens: number;
    badTokens: number;
    noiseTokens: number;
    lastSeenAt: string;
    tags: Set<string>;
    holderRankTotal: number;
    supplyHeldTotal: number;
  }>();

  for (const [tokenKey, snapshot] of Object.entries(data.tokenWallets)) {
    const label = data.labels[tokenKey];

    if (label === undefined) {
      continue;
    }

    for (const holder of snapshot.holders) {
      if (isPoolOrExchange(holder)) {
        continue;
      }

      const walletKey = normalizeAddress(holder.address);
      const builder = builders.get(walletKey) ?? {
        address: holder.address,
        tokensSeen: 0,
        goodTokens: 0,
        badTokens: 0,
        noiseTokens: 0,
        lastSeenAt: snapshot.observedAt,
        tags: new Set<string>(),
        holderRankTotal: 0,
        supplyHeldTotal: 0,
      };

      builder.tokensSeen += 1;
      builder.goodTokens += label === "good" ? 1 : 0;
      builder.badTokens += label === "bad" ? 1 : 0;
      builder.noiseTokens += label === "noise" ? 1 : 0;
      builder.lastSeenAt = latestIso(builder.lastSeenAt, snapshot.observedAt);
      builder.holderRankTotal += holder.rank;
      builder.supplyHeldTotal += toNumber(holder.amountPercentage);

      for (const tag of getWalletTags(holder)) {
        builder.tags.add(tag);
      }

      builders.set(walletKey, builder);
    }
  }

  const entries: Record<string, WalletRegistryEntry> = {};

  for (const [walletKey, builder] of builders.entries()) {
    const score = scoreWallet(builder);

    entries[walletKey] = {
      address: builder.address,
      score,
      confidence: confidenceFromScore(score),
      tokensSeen: builder.tokensSeen,
      goodTokens: builder.goodTokens,
      badTokens: builder.badTokens,
      noiseTokens: builder.noiseTokens,
      lastSeenAt: builder.lastSeenAt,
      tags: [...builder.tags].sort(),
      avgHolderRank: round(builder.holderRankTotal / builder.tokensSeen, 2),
      avgSupplyHeld: round(builder.supplyHeldTotal / builder.tokensSeen, 6),
    };
  }

  return entries;
}

function scoreWalletConfidence(
  holders: StoredWalletHolder[],
  registry: Record<string, WalletRegistryEntry>,
): WalletConfidenceSummary {
  const walletHolders = holders.filter((holder) => !isPoolOrExchange(holder));
  const knownWallets = walletHolders
    .map((holder) => registry[normalizeAddress(holder.address)])
    .filter((entry): entry is WalletRegistryEntry => entry !== undefined);
  const knownGoodWallets = knownWallets.filter((wallet) => wallet.score >= 65).length;
  const knownBadWallets = knownWallets.filter((wallet) => wallet.score <= 35).length;
  const riskyWallets = walletHolders.filter(isRiskyHolder).length;

  if (knownWallets.length === 0) {
    return {
      score: undefined,
      level: "unknown",
      knownWallets: 0,
      knownGoodWallets: 0,
      knownBadWallets: 0,
      riskyWallets,
      topKnownWallets: [],
    };
  }

  const knownScoreAverage = knownWallets.reduce((sum, wallet) => sum + wallet.score, 0) / knownWallets.length;
  const score = clamp(Math.round(knownScoreAverage + knownGoodWallets * 3 - knownBadWallets * 5 - riskyWallets), 0, 100);

  return {
    score,
    level: confidenceFromScore(score),
    knownWallets: knownWallets.length,
    knownGoodWallets,
    knownBadWallets,
    riskyWallets,
    topKnownWallets: knownWallets
      .sort((left, right) => right.score - left.score)
      .slice(0, 3)
      .map((wallet) => ({
        address: wallet.address,
        score: wallet.score,
      })),
  };
}

function scoreWallet(builder: {
  goodTokens: number;
  badTokens: number;
  noiseTokens: number;
  tags: Set<string>;
}): number {
  let score = 50;

  score += builder.goodTokens * 12;
  score -= builder.badTokens * 10;
  score -= builder.noiseTokens * 4;

  if (builder.tags.has("smart_degen")) {
    score += 5;
  }

  if (builder.tags.has("renowned")) {
    score += 4;
  }

  if (builder.tags.has("bundler")) {
    score -= 8;
  }

  if (builder.tags.has("dev")) {
    score -= 10;
  }

  if (builder.tags.has("rat_trader")) {
    score -= 8;
  }

  if (builder.tags.has("transfer_in")) {
    score -= 5;
  }

  if (builder.tags.has("suspicious")) {
    score -= 10;
  }

  return clamp(score, 0, 100);
}

function isPoolOrExchange(holder: StoredWalletHolder): boolean {
  return String(holder.addrType) === "2" || (holder.exchange ?? "").trim().length > 0;
}

function isRiskyHolder(holder: StoredWalletHolder): boolean {
  const tags = new Set(getWalletTags(holder));
  return (
    tags.has("bundler") ||
    tags.has("dev") ||
    tags.has("rat_trader") ||
    tags.has("suspicious") ||
    toBoolean(holder.transferIn) ||
    toBoolean(holder.isSuspicious)
  );
}

function getWalletTags(holder: StoredWalletHolder): string[] {
  const tags = [...holder.tags, ...holder.makerTokenTags]
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 0);

  if (toBoolean(holder.transferIn)) {
    tags.push("transfer_in");
  }

  if (toBoolean(holder.isSuspicious)) {
    tags.push("suspicious");
  }

  return [...new Set(tags)];
}

function normalizeStore(data: Partial<PerformanceStoreData>): PerformanceStoreData {
  const trackedTokens = normalizeTrackedTokens(data.trackedTokens ?? {});
  const tokenWallets = normalizeTokenWallets(data.tokenWallets ?? {});
  const normalized: PerformanceStoreData = {
    version: 3,
    trackedTokens,
    missedTokens: normalizeMissedTokens(data.missedTokens ?? []),
    labels: normalizeLabels(data.labels ?? {}, trackedTokens, tokenWallets),
    analyses: normalizeAnalyses(data.analyses ?? []),
    tokenWallets,
    wallets: data.wallets ?? {},
    alertHistory: normalizeAlertHistory(data.alertHistory ?? {}),
  };

  if (Object.keys(normalized.tokenWallets).length > 0) {
    normalized.wallets = buildWalletRegistry(normalized);
  }

  return normalized;
}

function normalizeTrackedTokens(records: Record<string, TrackedTokenRecord>): Record<string, TrackedTokenRecord> {
  const normalized: Record<string, TrackedTokenRecord> = {};

  for (const record of Object.values(records)) {
    const chain = record.chain || "sol";
    normalized[normalizeTokenKey(record.address, chain)] = {
      ...record,
      chain,
      analyses: normalizeAnalyses(record.analyses),
    };
  }

  return normalized;
}

function normalizeMissedTokens(records: MissedTokenRecord[]): MissedTokenRecord[] {
  return records.map((record) => ({
    ...record,
    chain: record.chain || record.analysis?.token.chain || "sol",
    ...(record.analysis === undefined ? {} : { analysis: normalizeAnalysis(record.analysis) }),
  }));
}

function normalizeLabels(
  labels: Record<string, TokenLabel>,
  trackedTokens: Record<string, TrackedTokenRecord>,
  tokenWallets: Record<string, TokenWalletSnapshotRecord>,
): Record<string, TokenLabel> {
  const normalized: Record<string, TokenLabel> = {};
  const knownChainsByAddress = getKnownChainsByAddress(trackedTokens, tokenWallets);

  for (const [key, label] of Object.entries(labels)) {
    if (isChainQualifiedTokenKey(key)) {
      normalized[key.toLowerCase()] = label;
      continue;
    }

    const normalizedAddress = normalizeAddress(key);
    const knownChains = knownChainsByAddress.get(normalizedAddress);
    const chain = knownChains?.size === 1 ? [...knownChains][0] : "sol";
    normalized[normalizeTokenKey(normalizedAddress, chain)] = label;
  }

  return normalized;
}

function getKnownChainsByAddress(
  trackedTokens: Record<string, TrackedTokenRecord>,
  tokenWallets: Record<string, TokenWalletSnapshotRecord>,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();

  for (const record of [...Object.values(trackedTokens), ...Object.values(tokenWallets)]) {
    const key = normalizeAddress(record.address);
    const chains = result.get(key) ?? new Set<string>();
    chains.add(record.chain);
    result.set(key, chains);
  }

  return result;
}

function normalizeAnalyses(analyses: StoredAnalysis[]): StoredAnalysis[] {
  return analyses.map(normalizeAnalysis);
}

function normalizeAnalysis(analysis: StoredAnalysis): StoredAnalysis {
  return {
    ...analysis,
    token: {
      ...analysis.token,
      chain: analysis.token.chain ?? "sol",
    },
  };
}

function normalizeTokenWallets(records: Record<string, TokenWalletSnapshotRecord>): Record<string, TokenWalletSnapshotRecord> {
  const normalized: Record<string, TokenWalletSnapshotRecord> = {};

  for (const record of Object.values(records)) {
    const chain = record.chain || "sol";
    normalized[normalizeTokenKey(record.address, chain)] = {
      ...record,
      chain,
    };
  }

  return normalized;
}

function emptyStore(): PerformanceStoreData {
  return {
    version: 3,
    trackedTokens: {},
    missedTokens: [],
    labels: {},
    analyses: [],
    tokenWallets: {},
    wallets: {},
    alertHistory: {},
  };
}

function trimAnalyses(analyses: StoredAnalysis[]): StoredAnalysis[] {
  return analyses.slice(-MAX_ANALYSES_PER_TOKEN);
}

function trimGlobalAnalyses(analyses: StoredAnalysis[]): StoredAnalysis[] {
  return analyses.slice(-MAX_GLOBAL_ANALYSES);
}

function normalizeAddress(address: string): string {
  return address.toLowerCase();
}

function normalizeTokenKey(address: string, chain: string | undefined): string {
  const normalizedAddress = normalizeAddress(address);
  return chain === undefined ? normalizedAddress : `${chain}:${normalizedAddress}`;
}

function isChainQualifiedTokenKey(key: string): boolean {
  return key.includes(":");
}

function normalizeAlertHistory(records: Record<string, AlertHistoryEntry>): Record<string, AlertHistoryEntry> {
  const normalized: Record<string, AlertHistoryEntry> = {};

  for (const [key, entry] of Object.entries(records)) {
    const normalizedKey = isChainQualifiedTokenKey(key) ? key.toLowerCase() : normalizeTokenKey(key, "sol");
    normalized[normalizedKey] = entry;
  }

  return normalized;
}

function isAlertEntryActive(
  entry: AlertHistoryEntry | undefined,
  ttlMs: number,
  now: number,
): entry is AlertHistoryEntry {
  if (entry === undefined) {
    return false;
  }

  if (ttlMs <= 0) {
    return true;
  }

  return now - new Date(entry.lastAlertAt).getTime() <= ttlMs;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
}

function toBoolean(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function latestIso(left: string, right: string): string {
  return new Date(left).getTime() >= new Date(right).getTime() ? left : right;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function confidenceFromScore(score: number): "low" | "medium" | "high" {
  if (score >= 70) {
    return "high";
  }

  if (score >= 55) {
    return "medium";
  }

  return "low";
}

function round(value: number, fractionDigits: number): number {
  return Number(value.toFixed(fractionDigits));
}

function formatLaunchpadPlatforms(value: string | string[] | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  return Array.isArray(value) ? value.join(", ") : value;
}

function addIfPresent<TKey extends keyof StoredTokenMetrics>(
  metrics: StoredTokenMetrics,
  key: TKey,
  value: StoredTokenMetrics[TKey] | undefined,
): void {
  if (value !== undefined) {
    metrics[key] = value;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
