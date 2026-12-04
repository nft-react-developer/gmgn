import type { AppConfig, TrendingProfile } from "./config.js";
import { getMissingAutoBuyKeys } from "./config.js";
import { applyFastGrowthOverrides, ConfigOverridesStore } from "./config-overrides.js";
import { AutoBuyer } from "./auto-buyer.js";
import { AutoBuyStateStore } from "./auto-buy-state-store.js";
import {
  FastGrowthDetector,
  type FastGrowthScan,
  type TraderScoreBreakdown,
  formatFastGrowthAlertMessage,
} from "./fast-growth-alert.js";
import { GmgnClient, type TrendingToken } from "./gmgn-client.js";
import { TELEGRAM_BOT_COMMANDS, TelegramCommandHandler } from "./telegram-command-handler.js";
import { TelegramNotifier } from "./telegram-notifier.js";
import { TokenPerformanceService } from "./token-performance-service.js";
import { TokenPerformanceStore } from "./token-performance-store.js";

export async function startMonitor(config: AppConfig): Promise<void> {
  const configOverrides = new ConfigOverridesStore(config.configOverrides.storePath);
  applyFastGrowthOverrides(config, await configOverrides.read());

  if (config.autoBuy.enabled) {
    const missingAutoBuyKeys = getMissingAutoBuyKeys(config.autoBuy);

    if (missingAutoBuyKeys.length > 0) {
      throw new Error(`Auto buy is enabled but missing environment variables: ${missingAutoBuyKeys.join(", ")}`);
    }
  }

  const gmgn = new GmgnClient(
    config.gmgn.apiKey,
    config.gmgn.baseUrl,
    config.retry,
    config.gmgn.marketSource,
    config.gmgn.cliCommand,
  );
  const telegram = new TelegramNotifier(
    config.telegram.botToken,
    config.telegram.chatId,
    config.telegram.apiBaseUrl,
    config.retry,
  );
  const fastGrowthDetector = new FastGrowthDetector();
  const tokenPerformance = new TokenPerformanceService(
    gmgn,
    config,
    new TokenPerformanceStore(config.analytics.storePath),
  );
  const autoBuyState = new AutoBuyStateStore(config.autoBuy.statePath);
  const telegramCommandHandler = new TelegramCommandHandler(telegram, config, tokenPerformance, configOverrides, autoBuyState);
  const autoBuyer = new AutoBuyer(config.autoBuy, autoBuyState);

  await registerTelegramCommands(telegram);
  await telegram.sendMessage(buildStartupMessage(config));
  await telegramCommandHandler.discardPendingUpdates();

  await Promise.all([
    runLoop("telegram commands", config.monitor.commandPollIntervalMs, async () => {
      await telegramCommandHandler.handlePendingCommands();
    }),
    runLoop("gmgn market", config.monitor.pollIntervalMs, async () => {
      for (const profile of config.trending.profiles) {
        try {
          await collectMonitoringSnapshot(gmgn, telegram, fastGrowthDetector, tokenPerformance, autoBuyer, config, profile);
        } catch (error) {
          console.error(formatRuntimeError(`gmgn market:${profile.chain}`, error));
        }
      }

      await refreshTrackedTokens(tokenPerformance);
    }),
  ]);
}

async function registerTelegramCommands(telegram: TelegramNotifier): Promise<void> {
  try {
    await telegram.setMyCommands(TELEGRAM_BOT_COMMANDS);
  } catch (error) {
    console.warn(formatRuntimeError("telegram commands setup", error));
  }
}

async function runLoop(name: string, intervalMs: number, task: () => Promise<void>): Promise<never> {
  for (;;) {
    try {
      await task();
    } catch (error) {
      console.error(formatRuntimeError(name, error));
    }

    await sleep(intervalMs);
  }
}

async function collectMonitoringSnapshot(
  gmgn: GmgnClient,
  telegram: TelegramNotifier,
  fastGrowthDetector: FastGrowthDetector,
  tokenPerformance: TokenPerformanceService,
  autoBuyer: AutoBuyer,
  config: AppConfig,
  profile: TrendingProfile,
): Promise<void> {
  const tokens = await gmgn.getTrendingRank({
    chain: profile.chain,
    interval: profile.interval,
    limit: profile.limit,
    orderBy: profile.orderBy,
    direction: profile.direction,
  });

  const sourceValidatedTokens = filterByLaunchpadSource(tokens, profile);
  const filteredTokens = filterWatchedTokens(sourceValidatedTokens, config.monitor.watchedTokenAddresses);
  const scan = fastGrowthDetector.scanTokens(filteredTokens, config);

  logMonitoringSnapshot(tokens, sourceValidatedTokens, filteredTokens, scan, config, profile);

  for (const alert of scan.alerts) {
    const repeatCount = await tokenPerformance.getAlertRepeatCount(alert.token.address, profile.chain);
    await tokenPerformance.recordAlertWalletIntelligence(alert.token, profile.chain);
    await telegram.sendMessage(formatFastGrowthAlertMessage(alert, profile.chain, repeatCount));
    await tokenPerformance.recordAlertSent(alert.token.address, profile.chain);
    await maybeAutoBuy(autoBuyer, telegram, alert, profile.chain, repeatCount, config);
  }
}

async function maybeAutoBuy(
  autoBuyer: AutoBuyer,
  telegram: TelegramNotifier,
  alert: { token: TrendingToken },
  chain: string,
  repeatCount: number | undefined,
  config: AppConfig,
): Promise<void> {
  if (chain !== "sol") {
    return;
  }

  if (repeatCount !== undefined && repeatCount > 0) {
    return;
  }

  const marketCapUsd = toFiniteNumber(alert.token.market_cap);
  const minMarketCapUsd = config.fastGrowth.minMarketCapUsd;
  const maxMarketCapUsd = config.autoBuy.maxMarketCapUsd;

  if (minMarketCapUsd > 0 && marketCapUsd < minMarketCapUsd) {
    console.info(
      `[monitor:auto-buy] skipped address=${alert.token.address} reason=min_mc $${marketCapUsd} < $${minMarketCapUsd}`,
    );
    return;
  }

  if (maxMarketCapUsd > 0 && marketCapUsd > maxMarketCapUsd) {
    console.info(
      `[monitor:auto-buy] skipped address=${alert.token.address} reason=max_mc $${marketCapUsd} > $${maxMarketCapUsd}`,
    );
    return;
  }

  try {
    const outcome = await autoBuyer.maybeBuy(alert.token.address);

    console.info(`[monitor:auto-buy] ${outcome.status} address=${alert.token.address} detail=${outcome.detail}`);

    if (outcome.status !== "disabled") {
      await telegram.sendMessage(`🤖 Auto-buy: ${outcome.status}\n${outcome.detail}`);
    }
  } catch (error) {
    console.error(formatRuntimeError("auto-buy", error));
  }
}

function toFiniteNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function refreshTrackedTokens(tokenPerformance: TokenPerformanceService): Promise<void> {
  const trackedRefresh = await tokenPerformance.refreshTrackedTokens();
  if (trackedRefresh.refreshed > 0 || trackedRefresh.failed > 0) {
    console.info(
      `[monitor:token performance] refreshed=${trackedRefresh.refreshed} failed=${trackedRefresh.failed}`,
    );
  }
}

function logMonitoringSnapshot(
  gmgnTokens: TrendingToken[],
  sourceValidatedTokens: TrendingToken[],
  filteredTokens: TrendingToken[],
  scan: FastGrowthScan,
  config: AppConfig,
  profile: TrendingProfile,
): void {
  console.info(
    [
      "[monitor:gmgn market] snapshot",
      `chain=${profile.chain}`,
      `source=${config.gmgn.marketSource}`,
      "server_filters=off",
      `gmgn=${gmgnTokens.length}`,
      `launchpad_kept=${sourceValidatedTokens.length}`,
      `watchlist_kept=${filteredTokens.length}`,
      `scored=${scan.diagnostics.scannedTokens}`,
      `new=${scan.diagnostics.newTokens.length}`,
      `alerts=${scan.alerts.length}`,
      `blocked=${scan.diagnostics.blockedByManipulation.length}`,
      `rejected=${scan.diagnostics.rejectedByThreshold.length}`,
      `cooldown=${scan.diagnostics.coolingDown.length}`,
    ].join(" "),
  );

  logTokenSamples("raw GMGN sample", gmgnTokens.slice(0, 5), formatTokenForLog);
  logTokenSamples("launchpad dropped", getDroppedTokens(gmgnTokens, sourceValidatedTokens).slice(0, 5), (token) =>
    `${formatTokenForLog(token)} reason=launchpad mismatch allowed=${profile.launchpadPlatforms.join(",")}`,
  );

  if (config.monitor.watchedTokenAddresses.length > 0) {
    logTokenSamples("watchlist dropped", getDroppedTokens(sourceValidatedTokens, filteredTokens).slice(0, 5), (token) =>
      `${formatTokenForLog(token)} reason=not in WATCHED_TOKEN_ADDRESSES`,
    );
  }

  logTokenSamples("new tokens after filters", scan.diagnostics.newTokens.slice(0, 5), (diagnostic) =>
    `${formatTokenForLog(diagnostic.token)} score=${diagnostic.score} reasons=${diagnostic.reasons.join("; ") || "none"}`,
  );
  logTokenSamples("blocked by manipulation", scan.diagnostics.blockedByManipulation.slice(0, 5), (diagnostic) =>
    `${formatTokenForLog(diagnostic.token)} score=${diagnostic.score} reject=${diagnostic.rejectionReasons.join("; ")}`,
  );
  logTokenSamples("rejected by thresholds", scan.diagnostics.rejectedByThreshold.slice(0, 5), (diagnostic) =>
    `${formatTokenForLog(diagnostic.token)} score=${diagnostic.score} reject=${diagnostic.rejectionReasons.join("; ")}`,
  );
  logTokenSamples("top scored candidates", scan.diagnostics.topCandidates.slice(0, 5), (diagnostic) =>
    `${formatTokenForLog(diagnostic.token)} score=${diagnostic.score} breakdown=${formatScoreBreakdown(diagnostic.breakdown)}`,
  );
}

function logTokenSamples<TValue>(
  label: string,
  values: TValue[],
  formatter: (value: TValue) => string,
): void {
  if (values.length === 0) {
    return;
  }

  console.info(`[monitor:gmgn market] ${label}: ${values.map(formatter).join(" | ")}`);
}

function getDroppedTokens(source: TrendingToken[], kept: TrendingToken[]): TrendingToken[] {
  const keptTokens = new Set(kept.map(toTokenKey));
  return source.filter((token) => !keptTokens.has(toTokenKey(token)));
}

function formatTokenForLog(token: TrendingToken): string {
  return [
    token.chain ?? "unknown",
    token.symbol ?? "UNKNOWN",
    shortAddress(token.address),
    `platform=${formatLaunchpadPlatforms(token.launchpad_platform)}`,
    `rank=${token.rank ?? "n/a"}`,
    `vol=${token.volume ?? "n/a"}`,
    `liq=${token.liquidity ?? "n/a"}`,
    `swaps=${token.swaps ?? "n/a"}`,
    `holders=${token.holder_count ?? "n/a"}`,
    `rug=${token.rug_ratio ?? "n/a"}`,
    `bundler=${token.bundler_rate ?? "n/a"}`,
    `insider=${token.rat_trader_amount_rate ?? "n/a"}`,
  ].join(" ");
}

function formatScoreBreakdown(breakdown: TraderScoreBreakdown): string {
  return [
    `momentum=${breakdown.momentum.score}`,
    `liquidity=${breakdown.liquidity.score}`,
    `holders=${breakdown.holderRisk.score}`,
    `manipulation=${breakdown.manipulation.score}`,
  ].join(",");
}

function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }

  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function formatLaunchpadPlatforms(value: string | string[] | undefined): string {
  if (value === undefined) {
    return "unknown";
  }

  return Array.isArray(value) ? value.join(",") : value;
}

function buildStartupMessage(config: AppConfig): string {
  return [
    "GMGN monitor started.",
    `Poll interval: ${config.monitor.pollIntervalMs}ms.`,
    `Command poll interval: ${config.monitor.commandPollIntervalMs}ms.`,
    formatWatchlistMode(config.monitor.watchedTokenAddresses),
    `Trending profiles: ${config.trending.profiles.map(formatTrendingProfile).join(" | ")}.`,
    `Fast growth: min volume $${config.fastGrowth.minVolumeUsd}, min swaps ${config.fastGrowth.minSwaps}, min holders ${config.fastGrowth.minHolderCount}, min mcap $${config.fastGrowth.minMarketCapUsd}.`,
    `Token analytics store: ${config.analytics.storePath}.`,
    "Commands: /status, /config, /analyze, /track, /missed, /label, /review.",
  ].join("\n");
}

function formatWatchlistMode(watchedTokenAddresses: string[]): string {
  if (watchedTokenAddresses.length === 0) {
    return "Watchlist: disabled; scanning GMGN trending tokens.";
  }

  return `Watchlist: ${watchedTokenAddresses.length} token${watchedTokenAddresses.length === 1 ? "" : "s"}.`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRuntimeError(loopName: string, error: unknown): string {
  if (error instanceof Error) {
    return `[monitor:${loopName}] ${error.message}`;
  }

  return `[monitor:${loopName}] Unknown runtime error`;
}

function filterWatchedTokens(
  tokens: TrendingToken[],
  watchedTokenAddresses: string[],
): TrendingToken[] {
  if (watchedTokenAddresses.length === 0) {
    return tokens;
  }

  const watched = new Set(watchedTokenAddresses.map((address) => address.toLowerCase()));
  return tokens.filter((token) => watched.has(token.address.toLowerCase()) || watched.has(toTokenKey(token)));
}

function filterByLaunchpadSource(tokens: TrendingToken[], profile: TrendingProfile): TrendingToken[] {
  if (!profile.requireLaunchpadMatch) {
    return tokens;
  }

  const allowedPlatforms = new Set(
    profile.launchpadPlatforms.map((platform) => normalizeLaunchpadPlatform(platform)),
  );

  return tokens.filter((token) => {
    const launchpadPlatforms = normalizeLaunchpadPlatforms(token.launchpad_platform);

    if (launchpadPlatforms.some((launchpad) => allowedPlatforms.has(launchpad))) {
      return true;
    }

    if (!profile.addressSuffixFallback) {
      return false;
    }

    return token.address.toLowerCase().endsWith(profile.fallbackAddressSuffix.toLowerCase());
  });
}

function normalizeLaunchpadPlatforms(value: string | string[] | undefined): string[] {
  if (value === undefined) {
    return [];
  }

  const values = Array.isArray(value) ? value : [value];

  return values
    .map((platform) => normalizeLaunchpadPlatform(platform))
    .filter((platform) => platform.length > 0);
}

function normalizeLaunchpadPlatform(value: string): string {
  return value.trim().toLowerCase();
}

function formatConfiguredLaunchpads(platforms: string[]): string {
  return platforms.length === 0 ? "all platforms" : platforms.join(", ");
}

function formatTrendingProfile(profile: TrendingProfile): string {
  return [
    `${profile.chain}/${profile.interval}`,
    formatConfiguredLaunchpads(profile.launchpadPlatforms),
    `launchpad=${profile.requireLaunchpadMatch ? "on" : "off"}`,
  ].join(" ");
}

function toTokenKey(token: TrendingToken): string {
  return `${token.chain ?? "unknown"}:${token.address.toLowerCase()}`;
}
