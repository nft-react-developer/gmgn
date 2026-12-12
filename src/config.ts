export type TrendingChain = "sol" | "bsc" | "base" | "eth" | "robinhood";

export type TrendingProfile = {
  chain: TrendingChain;
  interval: "1m" | "5m" | "1h" | "6h" | "24h";
  limit: number;
  launchpadPlatforms: string[];
  orderBy: string;
  direction: "asc" | "desc";
  requireLaunchpadMatch: boolean;
  addressSuffixFallback: boolean;
  fallbackAddressSuffix: string;
};

export type AutoBuyConfig = {
  enabled: boolean;
  fastGrowthEnabled: boolean;
  creatorEnabled: boolean;
  botUsername: string;
  amountSol: number;
  maxPerDay: number;
  maxMarketCapUsd: number;
  responseTimeoutMs: number;
  apiId: number | undefined;
  apiHash: string | undefined;
  session: string | undefined;
  statePath: string;
};

export type AppConfig = {
  gmgn: {
    apiKey: string;
    baseUrl: string;
    marketSource: "cli" | "openapi";
    cliCommand: string;
  };
  telegram: {
    botToken: string;
    chatId: string;
    apiBaseUrl: string;
  };
  monitor: {
    pollIntervalMs: number;
    commandPollIntervalMs: number;
    watchedTokenAddresses: string[];
  };
  creatorWatch: {
    wallets: string[];
    rpcUrl: string | undefined;
    statePath: string;
    pollIntervalMs: number;
  };
  analytics: {
    storePath: string;
    defaultTrackHours: number;
    alertHistoryTtlMs: number;
  };
  configOverrides: {
    storePath: string;
  };
  retry: {
    maxAttempts: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
  trending: TrendingProfile & {
    profiles: TrendingProfile[];
  };
  autoBuy: AutoBuyConfig;
  fastGrowth: {
    minVolumeUsd: number;
    minSwaps: number;
    minLiquidityUsd: number;
    minPriceChangePercent: number;
    minHotLevel: number;
    minBuySellRatio: number;
    volumeGrowthMultiplier: number;
    alertCooldownMs: number;
    minTraderScore: number;
    minHolderCount: number;
    minMarketCapUsd: number;
    maxTop10HolderRate: number;
    minSmartDegenCount: number;
    minRenownedCount: number;
    maxRugRatio: number;
    maxBundlerRate: number;
    maxInsiderRate: number;
  };
};

export class ConfigError extends Error {
  constructor(readonly missingKeys: string[]) {
    super(`Missing required environment variables: ${missingKeys.join(", ")}`);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  loadProjectEnvFile();

  const missingKeys = requiredKeys.filter((key) => isBlank(env[key]));

  if (missingKeys.length > 0) {
    throw new ConfigError(missingKeys);
  }

  const trendingProfiles = readTrendingProfiles(env);
  const primaryTrendingProfile = trendingProfiles[0];

  if (primaryTrendingProfile === undefined) {
    throw new Error("Expected at least one trending profile");
  }

  const creatorWatchWallets = readCsv(env.WATCHED_CREATOR_WALLETS);
  const creatorWatchRpcUrl = readOptionalHttpUrl(env.SOLANA_RPC_URL);

  if (creatorWatchWallets.length > 0 && creatorWatchRpcUrl === undefined) {
    throw new Error("WATCHED_CREATOR_WALLETS is set but SOLANA_RPC_URL is missing");
  }

  return {
    gmgn: {
      apiKey: env.GMGN_API_KEY as string,
      baseUrl: readUrl(env.GMGN_BASE_URL, "https://openapi.gmgn.ai"),
      marketSource: readEnum(env.GMGN_MARKET_SOURCE, ["cli", "openapi"], "cli"),
      cliCommand: env.GMGN_CLI_COMMAND?.trim() || "./node_modules/.bin/gmgn-cli",
    },
    telegram: {
      botToken: env.TELEGRAM_BOT_TOKEN as string,
      chatId: env.TELEGRAM_CHAT_ID as string,
      apiBaseUrl: readUrl(env.TELEGRAM_API_BASE_URL, "https://api.telegram.org"),
    },
    monitor: {
      pollIntervalMs: readPositiveInteger(env.POLL_INTERVAL_MS, 30_000),
      commandPollIntervalMs: readPositiveInteger(env.COMMAND_POLL_INTERVAL_MS, 5_000),
      watchedTokenAddresses: readCsv(env.WATCHED_TOKEN_ADDRESSES),
    },
    creatorWatch: {
      wallets: creatorWatchWallets,
      rpcUrl: creatorWatchRpcUrl,
      statePath: env.CREATOR_WATCH_STATE_PATH?.trim() || "data/creator-watch-state.json",
      // Slower than the market loop on purpose: the 25-min creation window
      // makes a 2-min cadence more than enough, and it divides RPC credits.
      pollIntervalMs: readPositiveInteger(env.CREATOR_WATCH_INTERVAL_MS, 120_000),
    },
    analytics: {
      storePath: env.TOKEN_ANALYTICS_STORE_PATH?.trim() || "data/token-performance.json",
      defaultTrackHours: readPositiveInteger(env.DEFAULT_TRACK_HOURS, 6),
      alertHistoryTtlMs: readIntegerInRange(env.ALERT_HISTORY_TTL_MS, 7 * 24 * 60 * 60 * 1000, 0, Number.MAX_SAFE_INTEGER),
    },
    configOverrides: {
      storePath: env.CONFIG_OVERRIDES_STORE_PATH?.trim() || "data/config-overrides.json",
    },
    retry: {
      maxAttempts: readIntegerInRange(env.RETRY_MAX_ATTEMPTS, 3, 1, 10),
      baseDelayMs: readIntegerInRange(env.RETRY_BASE_DELAY_MS, 500, 0, 60_000),
      maxDelayMs: readIntegerInRange(env.RETRY_MAX_DELAY_MS, 5_000, 0, 300_000),
    },
    trending: {
      ...primaryTrendingProfile,
      profiles: trendingProfiles,
    },
    autoBuy: {
      enabled: readBoolean(env.AUTO_BUY_ENABLED, false),
      fastGrowthEnabled: readBoolean(env.AUTO_BUY_FAST_GROWTH_ENABLED, true),
      creatorEnabled: readBoolean(env.AUTO_BUY_CREATOR_ENABLED, true),
      botUsername: env.AUTO_BUY_BOT_USERNAME?.trim() || "trojan",
      amountSol: readPositiveNumber(env.AUTO_BUY_AMOUNT_SOL, 0.3),
      maxPerDay: readIntegerInRange(env.AUTO_BUY_MAX_PER_DAY, 1, 0, Number.MAX_SAFE_INTEGER),
      maxMarketCapUsd: readNonNegativeNumber(env.AUTO_BUY_MAX_MC_USD, 700_000),
      responseTimeoutMs: readIntegerInRange(env.AUTO_BUY_RESPONSE_TIMEOUT_MS, 30_000, 1_000, 300_000),
      apiId: readOptionalPositiveInteger(env.TG_API_ID, "TG_API_ID"),
      apiHash: readOptionalSecret(env.TG_API_HASH),
      session: readOptionalSecret(env.TG_USER_SESSION),
      statePath: env.AUTO_BUY_STATE_PATH?.trim() || "data/auto-buy-state.json",
    },
    fastGrowth: {
      minVolumeUsd: readNonNegativeNumber(env.MIN_VOLUME_USD, 10_000),
      minSwaps: readIntegerInRange(env.MIN_SWAPS, 20, 0, Number.MAX_SAFE_INTEGER),
      minLiquidityUsd: readNonNegativeNumber(env.MIN_LIQUIDITY_USD, 10_000),
      minPriceChangePercent: readNumber(env.MIN_PRICE_CHANGE_PERCENT, 8),
      minHotLevel: readNonNegativeNumber(env.MIN_HOT_LEVEL, 1),
      minBuySellRatio: readNonNegativeNumber(env.MIN_BUY_SELL_RATIO, 1.3),
      volumeGrowthMultiplier: readNonNegativeNumber(env.VOLUME_GROWTH_MULTIPLIER, 2),
      alertCooldownMs: readIntegerInRange(env.ALERT_COOLDOWN_MS, 600_000, 0, Number.MAX_SAFE_INTEGER),
      minTraderScore: readNonNegativeNumber(env.MIN_TRADER_SCORE, 75),
      minHolderCount: readIntegerInRange(env.MIN_HOLDER_COUNT, 50, 0, Number.MAX_SAFE_INTEGER),
      minMarketCapUsd: readNonNegativeNumber(env.MIN_MARKET_CAP_USD, 0),
      maxTop10HolderRate: readNonNegativeNumber(env.MAX_TOP_10_HOLDER_RATE, 0.35),
      minSmartDegenCount: readIntegerInRange(env.MIN_SMART_DEGEN_COUNT, 0, 0, Number.MAX_SAFE_INTEGER),
      minRenownedCount: readIntegerInRange(env.MIN_RENOWNED_COUNT, 0, 0, Number.MAX_SAFE_INTEGER),
      maxRugRatio: readNonNegativeNumber(env.MAX_RUG_RATIO, 0.3),
      maxBundlerRate: readNonNegativeNumber(env.MAX_BUNDLER_RATE, 0.3),
      maxInsiderRate: readNonNegativeNumber(env.MAX_INSIDER_RATE, 0.3),
    },
  };
}

function loadProjectEnvFile(): void {
  try {
    process.loadEnvFile?.(".env");
  } catch (error) {
    if (isMissingEnvFileError(error)) {
      return;
    }

    throw error;
  }
}

function isMissingEnvFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

const requiredKeys = ["GMGN_API_KEY", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"] as const;
const TRENDING_CHAINS = ["sol", "bsc", "base", "eth", "robinhood"] as const;
const TRENDING_INTERVALS = ["1m", "5m", "1h", "6h", "24h"] as const;

export function isTrendingChain(value: string): value is TrendingChain {
  return TRENDING_CHAINS.includes(value as TrendingChain);
}

function readTrendingProfiles(env: Record<string, string | undefined>): TrendingProfile[] {
  const chains = readTrendingChains(env);
  const useGlobalLaunchpadSettings = chains.length === 1;

  return chains.map((chain) => {
    const launchpadPlatformsValue = readLaunchpadPlatformsEnv(env, chain, useGlobalLaunchpadSettings);
    const launchpadPlatforms = readCsv(launchpadPlatformsValue, defaultLaunchpadPlatforms(chain));
    const hasConfiguredLaunchpadPlatforms = !isBlank(launchpadPlatformsValue);
    const useGlobalFallback = shouldUseGlobalLaunchpadSettings(env, chain, useGlobalLaunchpadSettings);

    return {
      chain,
      interval: readEnum(readChainEnv(env, "TRENDING_INTERVAL", chain), TRENDING_INTERVALS, "1m"),
      limit: readIntegerInRange(readChainEnv(env, "TRENDING_LIMIT", chain), 50, 1, 100),
      launchpadPlatforms,
      orderBy: readChainEnv(env, "TRENDING_ORDER_BY", chain)?.trim() || "volume",
      direction: readEnum(readChainEnv(env, "TRENDING_DIRECTION", chain), ["asc", "desc"], "desc"),
      requireLaunchpadMatch: readBoolean(
        readChainEnv(env, "REQUIRE_LAUNCHPAD_MATCH", chain, useGlobalFallback),
        hasConfiguredLaunchpadPlatforms || chain === "sol",
      ),
      addressSuffixFallback: readBoolean(
        readChainEnv(env, "PUMPFUN_ADDRESS_SUFFIX_FALLBACK", chain, useGlobalFallback),
        false,
      ),
      fallbackAddressSuffix: readChainEnv(env, "PUMPFUN_ADDRESS_SUFFIX", chain, useGlobalFallback)?.trim() || "pump",
    };
  });
}

function readTrendingChains(env: Record<string, string | undefined>): TrendingChain[] {
  const values = readCsv(env.TRENDING_CHAINS, [env.TRENDING_CHAIN?.trim() || "sol"]);
  const uniqueChains: TrendingChain[] = [];

  for (const value of values) {
    const chain = readEnum(value, TRENDING_CHAINS, "sol");

    if (!uniqueChains.includes(chain)) {
      uniqueChains.push(chain);
    }
  }

  return uniqueChains;
}

function readChainEnv(
  env: Record<string, string | undefined>,
  key: string,
  chain: TrendingChain,
  useGlobalFallback = true,
): string | undefined {
  return env[`${key}_${chain.toUpperCase()}`] ?? (useGlobalFallback ? env[key] : undefined);
}

function readLaunchpadPlatformsEnv(
  env: Record<string, string | undefined>,
  chain: TrendingChain,
  useGlobalLaunchpadSettings: boolean,
): string | undefined {
  return env[`TRENDING_PLATFORMS_${chain.toUpperCase()}`] ??
    (shouldUseGlobalLaunchpadSettings(env, chain, useGlobalLaunchpadSettings) ? env.TRENDING_PLATFORMS : undefined);
}

function shouldUseGlobalLaunchpadSettings(
  env: Record<string, string | undefined>,
  chain: TrendingChain,
  useGlobalLaunchpadSettings: boolean,
): boolean {
  return useGlobalLaunchpadSettings &&
    (chain === "sol" || !isSolDefaultLaunchpadList(env.TRENDING_PLATFORMS));
}

function isSolDefaultLaunchpadList(value: string | undefined): boolean {
  const platforms = readCsv(value);
  return platforms.length === 1 && platforms[0]?.toLowerCase() === "pump.fun";
}

function defaultLaunchpadPlatforms(chain: TrendingChain): string[] {
  return chain === "sol" ? ["Pump.fun"] : [];
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim().length === 0;
}

function readUrl(value: string | undefined, fallback: string): string {
  const rawValue = value?.trim() || fallback;
  const url = new URL(rawValue);
  return url.origin;
}

function readPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = isBlank(value) ? fallback : Number(value);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, got: ${value}`);
  }

  return parsed;
}

function readCsv(value: string | undefined, fallback: string[] = []): string[] {
  if (isBlank(value)) {
    return fallback;
  }

  return value!
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function readEnum<const TValue extends string>(
  value: string | undefined,
  allowedValues: readonly TValue[],
  fallback: TValue,
): TValue {
  if (isBlank(value)) {
    return fallback;
  }

  if (allowedValues.includes(value as TValue)) {
    return value as TValue;
  }

  throw new Error(`Expected one of ${allowedValues.join(", ")}, got: ${value}`);
}

function readNumber(value: string | undefined, fallback: number): number {
  if (isBlank(value)) {
    return fallback;
  }

  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    throw new Error(`Expected a number, got: ${value}`);
  }

  return parsed;
}

function readNonNegativeNumber(value: string | undefined, fallback: number): number {
  const parsed = readNumber(value, fallback);

  if (parsed < 0) {
    throw new Error(`Expected a non-negative number, got: ${value}`);
  }

  return parsed;
}

function readPositiveNumber(value: string | undefined, fallback: number): number {
  const parsed = readNumber(value, fallback);

  if (parsed <= 0) {
    throw new Error(`Expected a positive number, got: ${value}`);
  }

  return parsed;
}

function readOptionalPositiveInteger(value: string | undefined, key: string): number | undefined {
  if (isBlank(value)) {
    return undefined;
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected ${key} to be a positive integer`);
  }

  return parsed;
}

function readOptionalSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

// Unlike readUrl, this keeps the full URL including the query string: RPC
// providers (e.g. Helius) carry the API key as a query parameter. Errors
// never echo the value because it is effectively a credential.
function readOptionalHttpUrl(value: string | undefined): string | undefined {
  const trimmed = readOptionalSecret(value);

  if (trimmed === undefined) {
    return undefined;
  }

  let url: URL;

  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Expected SOLANA_RPC_URL to be a valid http(s) URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Expected SOLANA_RPC_URL to be a valid http(s) URL");
  }

  return trimmed;
}

export function getMissingAutoBuyKeys(config: AutoBuyConfig): string[] {
  const missingKeys: string[] = [];

  if (config.apiId === undefined) {
    missingKeys.push("TG_API_ID");
  }

  if (config.apiHash === undefined) {
    missingKeys.push("TG_API_HASH");
  }

  if (config.session === undefined) {
    missingKeys.push("TG_USER_SESSION");
  }

  return missingKeys;
}

function readIntegerInRange(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = isBlank(value) ? fallback : Number(value);

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Expected an integer between ${min} and ${max}, got: ${value}`);
  }

  return parsed;
}

function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (isBlank(value)) {
    return fallback;
  }

  const normalized = value!.trim().toLowerCase();

  if (["1", "true", "yes", "y", "on"].includes(normalized)) {
    return true;
  }

  if (["0", "false", "no", "n", "off"].includes(normalized)) {
    return false;
  }

  throw new Error(`Expected a boolean, got: ${value}`);
}
