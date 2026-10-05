import { isTrendingChain, type AppConfig, type TrendingChain, type TrendingProfile } from "./config.js";
import {
  analyzeFastGrowthToken,
  snapshotTrendingToken,
  type WalletConfidenceSummary,
} from "./fast-growth-alert.js";
import { GmgnClient, type TrendingToken } from "./gmgn-client.js";
import { buildAddressCodeMessage, buildCodeMessage, type TelegramMessage } from "./telegram-notifier.js";
import {
  TokenPerformanceStore,
  type PerformanceStoreData,
  type AnalysisSource,
  type StoredAnalysis,
  type TokenLabel,
  toStoredAnalysis,
} from "./token-performance-store.js";

const ALERT_WALLET_ENRICHMENT_TIMEOUT_MS = 2_500;

export class TokenPerformanceService {
  constructor(
    private readonly gmgn: GmgnClient,
    private readonly config: AppConfig,
    private readonly store: TokenPerformanceStore,
  ) {}

  async analyze(address: string, source: AnalysisSource = "analyze-command", chain: TrendingChain = this.config.trending.chain): Promise<StoredAnalysis> {
    const analysis = await this.buildAnalysis(address, source, chain);
    await this.store.recordTrackedAnalysis(address, analysis);
    return analysis;
  }

  async track(address: string, hours = this.config.analytics.defaultTrackHours, chain: TrendingChain = this.config.trending.chain): Promise<StoredAnalysis> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + hours * 60 * 60 * 1_000);
    const analysis = await this.buildAnalysis(address, "track-command", chain);

    await this.store.addTrackedToken(address, chain, expiresAt, analysis);
    return analysis;
  }

  async markMissed(address: string, chain: TrendingChain = this.config.trending.chain): Promise<StoredAnalysis> {
    const analysis = await this.buildAnalysis(address, "missed-command", chain);
    await this.store.recordMissedToken(address, chain, analysis);
    return analysis;
  }

  async label(address: string, label: TokenLabel, chain: TrendingChain = this.config.trending.chain): Promise<void> {
    await this.store.setLabel(address, chain, label);
  }

  async recordAlertWalletIntelligence(
    token: TrendingToken,
    chain: TrendingChain = (token.chain as TrendingChain | undefined) ?? this.config.trending.chain,
  ): Promise<WalletConfidenceSummary> {
    try {
      const holders = await withTimeout(
        this.gmgn.getTokenTopHolders(chain, token.address, 100),
        ALERT_WALLET_ENRICHMENT_TIMEOUT_MS,
      );
      return this.store.recordAlertWallets(token.address, chain, holders);
    } catch (error) {
      return {
        score: undefined,
        level: "unknown",
        knownWallets: 0,
        knownGoodWallets: 0,
        knownBadWallets: 0,
        riskyWallets: 0,
        topKnownWallets: [],
        unavailableReason: formatError(error),
      };
    }
  }

  async getAlertRepeatCount(address: string, chain: string): Promise<number> {
    return this.store.getAlertRepeatCount(address, chain, this.config.analytics.alertHistoryTtlMs);
  }

  async recordAlertSent(address: string, chain: string): Promise<void> {
    await this.store.recordAlertSent(address, chain, this.config.analytics.alertHistoryTtlMs);
  }

  async refreshTrackedTokens(): Promise<{ refreshed: number; failed: number }> {
    const trackedTokens = await this.store.getActiveTrackedTokens();
    let refreshed = 0;
    let failed = 0;

    for (const trackedToken of trackedTokens) {
      try {
        const chain = isTrendingChain(trackedToken.chain) ? trackedToken.chain : this.config.trending.chain;
        await this.analyze(trackedToken.address, "track-poll", chain);
        refreshed += 1;
      } catch (error) {
        failed += 1;
        console.warn(`[performance] failed to refresh ${shortAddress(trackedToken.address)}: ${formatError(error)}`);
      }
    }

    return { refreshed, failed };
  }

  private async buildAnalysis(address: string, source: AnalysisSource, chain: TrendingChain): Promise<StoredAnalysis> {
    const now = new Date();
    const token = await this.gmgn.getTokenProfile(chain, address, this.getTrendingProfile(chain).interval);
    const previous = await this.store.getPreviousSnapshot(address, chain);
    const diagnostic = analyzeFastGrowthToken(token, this.config, previous, now.getTime());
    const snapshot = snapshotTrendingToken(token, now.getTime());

    return toStoredAnalysis(token, diagnostic, snapshot, source, now);
  }

  private getTrendingProfile(chain: TrendingChain): TrendingProfile {
    return this.config.trending.profiles.find((profile) => profile.chain === chain) ?? this.config.trending;
  }

  async formatReview(): Promise<string> {
    const data = await this.store.readSummary();
    return buildReview(data, this.config.analytics.storePath).text;
  }

  async formatReviewMessage(): Promise<TelegramMessage> {
    const data = await this.store.readSummary();
    const review = buildReview(data, this.config.analytics.storePath);
    return buildCodeMessage(review.text, review.codeValues);
  }
}

function buildReview(data: PerformanceStoreData, storePath: string): { text: string; codeValues: string[] } {
  const now = Date.now();
  const activeTracked = Object.values(data.trackedTokens).filter((token) => new Date(token.expiresAt).getTime() > now);
  const rejectionCounts = new Map<string, number>();

  for (const analysis of data.analyses) {
    for (const reason of analysis.rejectionReasons) {
      rejectionCounts.set(reason, (rejectionCounts.get(reason) ?? 0) + 1);
    }
  }

  const topRejections = [...rejectionCounts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 5)
    .map(([reason, count]) => `- ${reason}: ${count}`)
    .join("\n");

  const labels = Object.values(data.labels).reduce<Record<TokenLabel, number>>(
    (acc, label) => {
      acc[label] += 1;
      return acc;
    },
    { good: 0, bad: 0, noise: 0 },
  );
  const topGoodWallets = formatTopWallets(
    Object.values(data.wallets).filter((wallet) => wallet.score >= 65),
    "good",
  );
  const topBadWallets = formatTopWallets(
    Object.values(data.wallets).filter((wallet) => wallet.score <= 35),
    "risky",
  );

  return {
    text: [
      "📊 Token performance review",
      `Tracked active: ${activeTracked.length}`,
      `Missed marked: ${data.missedTokens.length}`,
      `Analyses saved: ${data.analyses.length}`,
      `Wallets scored: ${Object.keys(data.wallets).length}`,
      `Labels: good=${labels.good}, bad=${labels.bad}, noise=${labels.noise}`,
      "",
      "Top rejection reasons:",
      topRejections || "- none yet",
      "",
      "Top good wallets:",
      topGoodWallets.text || "- none yet",
      "",
      "Top risky wallets:",
      topBadWallets.text || "- none yet",
      "",
      `Store: ${storePath}`,
    ].join("\n"),
    codeValues: [...topGoodWallets.addresses, ...topBadWallets.addresses],
  };
}

export function formatAnalysisMessage(title: string, analysis: StoredAnalysis): string {
  const token = analysis.token;

  return [
    title,
    `${token.symbol ?? "UNKNOWN"}${token.name === undefined ? "" : ` (${token.name})`}`,
    `Address: ${token.address}`,
    `Platform: ${token.platform ?? "unknown"}`,
    `Score: ${analysis.score} | Would alert: ${analysis.wouldAlert ? "yes" : "no"}`,
    formatStoredBreakdown(analysis),
    `Volume: $${formatCompact(toNumber(token.volume))} | Swaps: ${toNumber(token.swaps)}`,
    `Liquidity: $${formatCompact(toNumber(token.liquidity))} | MCap: $${formatCompact(toNumber(token.marketCap))}`,
    `Rejected by: ${analysis.rejectionReasons.join(", ") || "none"}`,
    `Reasons: ${analysis.reasons.slice(0, 8).join(", ") || "none"}`,
    `GMGN: https://gmgn.ai/${token.chain ?? "sol"}/token/${token.address}`,
  ].join("\n");
}

export function formatAnalysisTelegramMessage(title: string, analysis: StoredAnalysis): TelegramMessage {
  return buildAddressCodeMessage(formatAnalysisMessage(title, analysis), [analysis.token.address]);
}

export function parseTrackHours(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function formatStoredBreakdown(analysis: StoredAnalysis): string {
  return [
    "Breakdown:",
    `Momentum ${analysis.breakdown.momentum.score}`,
    `Liquidity ${analysis.breakdown.liquidity.score}`,
    `Holders/Risk ${analysis.breakdown.holderRisk.score}`,
    `Manipulation ${analysis.breakdown.manipulation.score}`,
  ].join(" | ");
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

function formatCompact(value: number): string {
  return Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatTopWallets(
  wallets: Array<{
    address: string;
    score: number;
    tokensSeen: number;
    goodTokens: number;
    badTokens: number;
    tags: string[];
  }>,
  direction: "good" | "risky",
): { text: string; addresses: string[] } {
  const sorted = wallets
    .sort((left, right) => direction === "good" ? right.score - left.score : left.score - right.score)
    .slice(0, 5);

  return {
    text: sorted
      .map((wallet) =>
        `- ${wallet.address} score=${wallet.score} seen=${wallet.tokensSeen} good=${wallet.goodTokens} bad=${wallet.badTokens} tags=${wallet.tags.slice(0, 4).join(",") || "none"}`,
      )
      .join("\n"),
    addresses: sorted.map((wallet) => wallet.address),
  };
}

function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }

  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

async function withTimeout<TValue>(
  promise: Promise<TValue>,
  timeoutMs: number,
): Promise<TValue> {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<TValue>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error(`timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}
