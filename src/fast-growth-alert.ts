import type { AppConfig } from "./config.js";
import type { TrendingToken } from "./gmgn-client.js";
import { buildAddressCodeMessage, type TelegramMessage } from "./telegram-notifier.js";

type ScoreBucket = {
  score: number;
  reasons: string[];
};

export type TraderScoreBreakdown = {
  momentum: ScoreBucket;
  liquidity: ScoreBucket;
  holderRisk: ScoreBucket;
  manipulation: ScoreBucket;
};

export type FastGrowthAlert = {
  token: TrendingToken;
  score: number;
  breakdown: TraderScoreBreakdown;
  reasons: string[];
};

export type WalletConfidenceSummary = {
  score: number | undefined;
  level: "unknown" | "low" | "medium" | "high";
  knownWallets: number;
  knownGoodWallets: number;
  knownBadWallets: number;
  riskyWallets: number;
  topKnownWallets: Array<{
    address: string;
    score: number;
  }>;
  unavailableReason?: string;
};

export type TokenScanDiagnostic = {
  token: TrendingToken;
  score: number;
  breakdown: TraderScoreBreakdown;
  reasons: string[];
  rejectionReasons: string[];
  isNewToken: boolean;
};

export type FastGrowthScan = {
  alerts: FastGrowthAlert[];
  diagnostics: {
    scannedTokens: number;
    newTokens: TokenScanDiagnostic[];
    blockedByManipulation: TokenScanDiagnostic[];
    rejectedByThreshold: TokenScanDiagnostic[];
    coolingDown: TokenScanDiagnostic[];
    topCandidates: TokenScanDiagnostic[];
  };
};

export type TokenSnapshot = {
  volumeUsd: number;
  rank: number;
  hotLevel: number;
  seenAt: number;
};

type TokenEvaluation = {
  shouldAlert: boolean;
  score: number;
  breakdown: TraderScoreBreakdown;
  reasons: string[];
  rejectionReasons: string[];
};

export class FastGrowthDetector {
  private readonly snapshots = new Map<string, TokenSnapshot>();
  private readonly lastAlertAt = new Map<string, number>();

  findAlerts(tokens: TrendingToken[], config: AppConfig, now = Date.now()): FastGrowthAlert[] {
    return this.scanTokens(tokens, config, now).alerts;
  }

  scanTokens(tokens: TrendingToken[], config: AppConfig, now = Date.now()): FastGrowthScan {
    const alerts: FastGrowthAlert[] = [];
    const newTokens: TokenScanDiagnostic[] = [];
    const blockedByManipulation: TokenScanDiagnostic[] = [];
    const rejectedByThreshold: TokenScanDiagnostic[] = [];
    const coolingDown: TokenScanDiagnostic[] = [];
    const evaluatedTokens: TokenScanDiagnostic[] = [];

    for (const token of tokens) {
      const address = token.address;

      if (!address) {
        continue;
      }

      const tokenKey = toTokenKey(token);
      const previous = this.snapshots.get(tokenKey);
      const current = toSnapshot(token, now);
      const diagnostic = analyzeFastGrowthToken(token, config, previous, now);

      this.snapshots.set(tokenKey, current);
      evaluatedTokens.push(diagnostic);

      if (diagnostic.isNewToken) {
        newTokens.push(diagnostic);
      }

      if (diagnostic.rejectionReasons.length > 0) {
        if (diagnostic.rejectionReasons.some((reason) => reason.startsWith("manipulation:"))) {
          blockedByManipulation.push(diagnostic);
        } else {
          rejectedByThreshold.push(diagnostic);
        }

        continue;
      }

      if (this.isCoolingDown(tokenKey, config.fastGrowth.alertCooldownMs, now)) {
        coolingDown.push(diagnostic);
        continue;
      }

      this.lastAlertAt.set(tokenKey, now);
      alerts.push({
        token,
        score: diagnostic.score,
        breakdown: diagnostic.breakdown,
        reasons: diagnostic.reasons,
      });
    }

    return {
      alerts: alerts.sort((left, right) => right.score - left.score),
      diagnostics: {
        scannedTokens: evaluatedTokens.length,
        newTokens: newTokens.sort(byScoreDesc),
        blockedByManipulation: blockedByManipulation.sort(byScoreDesc),
        rejectedByThreshold: rejectedByThreshold.sort(byScoreDesc),
        coolingDown: coolingDown.sort(byScoreDesc),
        topCandidates: evaluatedTokens.sort(byScoreDesc).slice(0, 5),
      },
    };
  }

  private isCoolingDown(tokenKey: string, cooldownMs: number, now: number): boolean {
    const lastAlertAt = this.lastAlertAt.get(tokenKey);
    return lastAlertAt !== undefined && now - lastAlertAt < cooldownMs;
  }
}

function toTokenKey(token: TrendingToken): string {
  return `${token.chain ?? "unknown"}:${token.address.toLowerCase()}`;
}

export function analyzeFastGrowthToken(
  token: TrendingToken,
  config: AppConfig,
  previous: TokenSnapshot | undefined,
  now = Date.now(),
): TokenScanDiagnostic {
  const current = toSnapshot(token, now);
  const evaluation = evaluateToken(token, current, previous, config);

  return {
    token,
    score: evaluation.score,
    breakdown: evaluation.breakdown,
    reasons: evaluation.reasons,
    rejectionReasons: evaluation.rejectionReasons,
    isNewToken: previous === undefined,
  };
}

export function snapshotTrendingToken(token: TrendingToken, seenAt = Date.now()): TokenSnapshot {
  return toSnapshot(token, seenAt);
}

function evaluateToken(
  token: TrendingToken,
  current: TokenSnapshot,
  previous: TokenSnapshot | undefined,
  config: AppConfig,
): TokenEvaluation {
  const manipulation = scoreManipulation(token, config);
  const momentum = scoreMomentum(token, current, previous, config);
  const liquidity = scoreLiquidity(token, current, config);
  const holderRisk = scoreHolderRisk(token, config);

  const breakdown: TraderScoreBreakdown = {
    momentum,
    liquidity,
    holderRisk,
    manipulation: manipulation.bucket,
  };
  const score = sumBuckets(breakdown);
  const reasons = formatReasons(breakdown);

  const holderCount = toNumber(token.holder_count);
  const marketCapUsd = toNumber(token.market_cap);
  const passesBaseThreshold =
    current.volumeUsd >= config.fastGrowth.minVolumeUsd &&
    toNumber(token.swaps) >= config.fastGrowth.minSwaps &&
    toNumber(token.liquidity) >= config.fastGrowth.minLiquidityUsd;
  const thresholdRejections: string[] = [];

  if (!passesBaseThreshold) {
    thresholdRejections.push(
      `base threshold: needs volume >= ${config.fastGrowth.minVolumeUsd}, swaps >= ${config.fastGrowth.minSwaps}, liquidity >= ${config.fastGrowth.minLiquidityUsd}`,
    );
  }

  if (config.fastGrowth.minHolderCount > 0 && holderCount < config.fastGrowth.minHolderCount) {
    thresholdRejections.push(`min holders: ${holderCount} < ${config.fastGrowth.minHolderCount}`);
  }

  if (config.fastGrowth.minMarketCapUsd > 0 && marketCapUsd < config.fastGrowth.minMarketCapUsd) {
    thresholdRejections.push(`min market cap: $${formatCompact(marketCapUsd)} < $${formatCompact(config.fastGrowth.minMarketCapUsd)}`);
  }

  const rejectionReasons = getRejectionReasons(
    manipulation.blockReasons,
    thresholdRejections,
    score,
    config,
  );

  return {
    shouldAlert: rejectionReasons.length === 0,
    score,
    breakdown,
    reasons,
    rejectionReasons,
  };
}

function scoreMomentum(
  token: TrendingToken,
  current: TokenSnapshot,
  previous: TokenSnapshot | undefined,
  config: AppConfig,
): ScoreBucket {
  const bucket: ScoreBucket = { score: 0, reasons: [] };
  const buySellRatio = ratio(toNumber(token.buys), toNumber(token.sells));
  const priceChange = Math.max(
    toNumber(token.price_change_percent),
    toNumber(token.price_change_percent1m),
    toNumber(token.price_change_percent5m),
    toNumber(token.price_change_percent1h),
  );

  if (current.hotLevel >= config.fastGrowth.minHotLevel) {
    addScore(bucket, 15, `hot level ${current.hotLevel}`);
  }

  if (priceChange >= config.fastGrowth.minPriceChangePercent) {
    addScore(bucket, 20, `price +${formatPercent(priceChange)}`);
  }

  if (buySellRatio >= config.fastGrowth.minBuySellRatio) {
    addScore(bucket, 10, `buy/sell ${buySellRatio.toFixed(2)}x`);
  }

  if (previous !== undefined) {
    const volumeMultiplier = ratio(current.volumeUsd, previous.volumeUsd);
    const rankImproved = previous.rank - current.rank;

    if (volumeMultiplier >= config.fastGrowth.volumeGrowthMultiplier) {
      addScore(bucket, 25, `volume ${volumeMultiplier.toFixed(2)}x vs last poll`);
    }

    if (rankImproved >= 5) {
      addScore(bucket, 10, `rank improved ${rankImproved}`);
    }
  }

  return bucket;
}

function scoreLiquidity(token: TrendingToken, current: TokenSnapshot, config: AppConfig): ScoreBucket {
  const bucket: ScoreBucket = { score: 0, reasons: [] };
  const swaps = toNumber(token.swaps);
  const liquidityUsd = toNumber(token.liquidity);

  if (config.fastGrowth.minVolumeUsd > 0 && current.volumeUsd >= config.fastGrowth.minVolumeUsd) {
    addScore(bucket, 25, `volume $${formatCompact(current.volumeUsd)}`);
  }

  if (config.fastGrowth.minSwaps > 0 && swaps >= config.fastGrowth.minSwaps) {
    addScore(bucket, 10, `${swaps} swaps`);
  }

  if (config.fastGrowth.minLiquidityUsd > 0 && liquidityUsd >= config.fastGrowth.minLiquidityUsd) {
    addScore(bucket, 10, `liquidity $${formatCompact(liquidityUsd)}`);
  }

  return bucket;
}

function scoreHolderRisk(token: TrendingToken, config: AppConfig): ScoreBucket {
  const bucket: ScoreBucket = { score: 0, reasons: [] };
  const holderCount = toNumber(token.holder_count);
  const top10HolderRate = toNumber(token.top_10_holder_rate);
  const smartDegenCount = toNumber(token.smart_degen_count);
  const renownedCount = toNumber(token.renowned_count);

  if (config.fastGrowth.minHolderCount > 0 && holderCount >= config.fastGrowth.minHolderCount) {
    addScore(bucket, 8, `${holderCount} holders`);
  }

  if (isPresent(token.top_10_holder_rate) && top10HolderRate <= config.fastGrowth.maxTop10HolderRate) {
    addScore(bucket, 8, `top 10 holders ${formatRate(top10HolderRate)}`);
  }

  if (
    config.fastGrowth.minSmartDegenCount > 0 &&
    smartDegenCount >= config.fastGrowth.minSmartDegenCount
  ) {
    addScore(bucket, 4, `${smartDegenCount} smart degens`);
  }

  if (config.fastGrowth.minRenownedCount > 0 && renownedCount >= config.fastGrowth.minRenownedCount) {
    addScore(bucket, 4, `${renownedCount} renowned wallets`);
  }

  return bucket;
}

function scoreManipulation(
  token: TrendingToken,
  config: AppConfig,
): { bucket: ScoreBucket; blocked: boolean; blockReasons: string[] } {
  const blockReasons: string[] = [];

  if (isWashTrading(token.is_wash_trading)) {
    blockReasons.push("wash trading");
  }

  if (isAboveIfPresent(token.rug_ratio, config.fastGrowth.maxRugRatio)) {
    blockReasons.push(`rug ratio > ${formatRate(config.fastGrowth.maxRugRatio)}`);
  }

  if (isAboveIfPresent(token.bundler_rate, config.fastGrowth.maxBundlerRate)) {
    blockReasons.push(`bundler rate > ${formatRate(config.fastGrowth.maxBundlerRate)}`);
  }

  if (isAboveIfPresent(token.rat_trader_amount_rate, config.fastGrowth.maxInsiderRate)) {
    blockReasons.push(`insider rate > ${formatRate(config.fastGrowth.maxInsiderRate)}`);
  }

  if (blockReasons.length > 0) {
    return {
      blocked: true,
      blockReasons,
      bucket: {
        score: 0,
        reasons: blockReasons.map((reason) => `blocked: ${reason}`),
      },
    };
  }

  return {
    blocked: false,
    blockReasons,
    bucket: {
      score: 15,
      reasons: ["manipulation filters clean"],
    },
  };
}

function getRejectionReasons(
  manipulationBlockReasons: string[],
  thresholdRejections: string[],
  score: number,
  config: AppConfig,
): string[] {
  const rejectionReasons: string[] = [];

  for (const reason of manipulationBlockReasons) {
    rejectionReasons.push(`manipulation: ${reason}`);
  }

  rejectionReasons.push(...thresholdRejections);

  if (score < config.fastGrowth.minTraderScore) {
    rejectionReasons.push(`score: ${score} < ${config.fastGrowth.minTraderScore}`);
  }

  return rejectionReasons;
}

function toSnapshot(token: TrendingToken, seenAt: number): TokenSnapshot {
  return {
    volumeUsd: toNumber(token.volume),
    rank: toNumber(token.rank),
    hotLevel: toNumber(token.hot_level),
    seenAt,
  };
}

export function formatFastGrowthAlert(alert: FastGrowthAlert, repeatCount?: number): string {
  return buildFastGrowthAlertText(alert, alert.token.chain ?? "sol", repeatCount);
}

export function formatFastGrowthAlertMessage(
  alert: FastGrowthAlert,
  chain = alert.token.chain ?? "sol",
  repeatCount?: number,
): TelegramMessage {
  const text = buildFastGrowthAlertText(alert, chain, repeatCount);
  return buildAddressCodeMessage(text, [alert.token.address]);
}

function buildFastGrowthAlertText(alert: FastGrowthAlert, chain: string, repeatCount?: number): string {
  const token = alert.token;
  const symbol = token.symbol ?? "UNKNOWN";
  const name = token.name ? ` (${token.name})` : "";
  const address = token.address;

  return [
    `🚀 Fast growth alert${formatAlertRepeatMarker(repeatCount)}`,
    `${symbol}${name}`,
    `Address: ${address}`,
    `Platform: ${formatLaunchpadPlatforms(token.launchpad_platform)}`,
    `Volume: $${formatCompact(toNumber(token.volume))} | MCap: $${formatCompact(toNumber(token.market_cap))}`,
    `GMGN: https://gmgn.ai/${chain}/token/${address}`,
  ].filter((line) => line.length > 0).join("\n");
}

function formatAlertRepeatMarker(repeatCount: number | undefined): string {
  if (repeatCount === undefined || repeatCount <= 0) {
    return "";
  }

  if (repeatCount > 5) {
    return " (+more)";
  }

  return ` (+${repeatCount})`;
}

function addScore(bucket: ScoreBucket, score: number, reason: string): void {
  bucket.score += score;
  bucket.reasons.push(reason);
}

function sumBuckets(breakdown: TraderScoreBreakdown): number {
  return (
    breakdown.momentum.score +
    breakdown.liquidity.score +
    breakdown.holderRisk.score +
    breakdown.manipulation.score
  );
}

function formatReasons(breakdown: TraderScoreBreakdown): string[] {
  return [
    ...formatBucketReasons("momentum", breakdown.momentum),
    ...formatBucketReasons("liquidity", breakdown.liquidity),
    ...formatBucketReasons("holders/risk", breakdown.holderRisk),
    ...formatBucketReasons("manipulation", breakdown.manipulation),
  ];
}

function formatBucketReasons(label: string, bucket: ScoreBucket): string[] {
  return bucket.reasons.map((reason) => `${label}: ${reason}`);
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

function ratio(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return numerator > 0 ? numerator : 0;
  }

  return numerator / denominator;
}

function isWashTrading(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function formatLaunchpadPlatforms(value: string | string[] | undefined): string {
  if (value === undefined) {
    return "unknown";
  }

  return Array.isArray(value) ? value.join(", ") : value;
}

function isAboveIfPresent(value: unknown, max: number): boolean {
  if (!isPresent(value)) {
    return false;
  }

  return toNumber(value) > max;
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function formatCompact(value: number): string {
  return Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatPercent(value: number): string {
  return `${value.toFixed(2)}%`;
}

function formatRate(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function byScoreDesc(left: TokenScanDiagnostic, right: TokenScanDiagnostic): number {
  return right.score - left.score;
}
