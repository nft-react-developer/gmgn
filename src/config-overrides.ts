import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AppConfig } from "./config.js";

export type FastGrowthOverrides = {
  minHolderCount?: number;
  minMarketCapUsd?: number;
  autoBuyEnabled?: boolean;
  autoBuyFastGrowthEnabled?: boolean;
  autoBuyCreatorEnabled?: boolean;
  autoBuyAmountSol?: number;
  autoBuyMaxPerDay?: number;
  autoBuyMaxMarketCapUsd?: number;
  creatorWallets?: string[];
  removedCreatorWallets?: string[];
};

const SOLANA_WALLET_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function isSolanaWalletAddress(value: string): boolean {
  return SOLANA_WALLET_PATTERN.test(value.trim());
}

export class ConfigOverridesStore {
  constructor(private readonly path: string) {}

  async read(): Promise<FastGrowthOverrides> {
    try {
      const raw = await readFile(this.path, "utf8");
      return normalizeOverrides(JSON.parse(raw) as Partial<FastGrowthOverrides>);
    } catch (error) {
      if (isMissingFile(error)) {
        return {};
      }

      throw error;
    }
  }

  async write(overrides: FastGrowthOverrides): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmpPath = `${this.path}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(overrides, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.path);
  }
}

export function applyFastGrowthOverrides(config: AppConfig, overrides: FastGrowthOverrides): void {
  if (overrides.minHolderCount !== undefined) {
    config.fastGrowth.minHolderCount = overrides.minHolderCount;
  }

  if (overrides.minMarketCapUsd !== undefined) {
    config.fastGrowth.minMarketCapUsd = overrides.minMarketCapUsd;
  }

  if (overrides.autoBuyEnabled !== undefined) {
    config.autoBuy.enabled = overrides.autoBuyEnabled;
  }

  if (overrides.autoBuyFastGrowthEnabled !== undefined) {
    config.autoBuy.fastGrowthEnabled = overrides.autoBuyFastGrowthEnabled;
  }

  if (overrides.autoBuyCreatorEnabled !== undefined) {
    config.autoBuy.creatorEnabled = overrides.autoBuyCreatorEnabled;
  }

  if (overrides.autoBuyAmountSol !== undefined) {
    config.autoBuy.amountSol = overrides.autoBuyAmountSol;
  }

  if (overrides.autoBuyMaxPerDay !== undefined) {
    config.autoBuy.maxPerDay = overrides.autoBuyMaxPerDay;
  }

  if (overrides.autoBuyMaxMarketCapUsd !== undefined) {
    config.autoBuy.maxMarketCapUsd = overrides.autoBuyMaxMarketCapUsd;
  }

  if (overrides.creatorWallets !== undefined || overrides.removedCreatorWallets !== undefined) {
    // Wallets removed at runtime must not come back from WATCHED_CREATOR_WALLETS
    // on restart: filter the env list against the deny-list before appending.
    if (overrides.removedCreatorWallets !== undefined) {
      const removed = new Set(overrides.removedCreatorWallets);
      config.creatorWatch.wallets = config.creatorWatch.wallets.filter((wallet) => !removed.has(wallet));
    }

    for (const wallet of overrides.creatorWallets ?? []) {
      if (!config.creatorWatch.wallets.includes(wallet)) {
        config.creatorWatch.wallets.push(wallet);
      }
    }
  }
}

function normalizeOverrides(raw: Partial<FastGrowthOverrides>): FastGrowthOverrides {
  const overrides: FastGrowthOverrides = {};

  if (isNonNegativeInteger(raw.minHolderCount)) {
    overrides.minHolderCount = raw.minHolderCount;
  }

  if (isNonNegativeInteger(raw.minMarketCapUsd)) {
    overrides.minMarketCapUsd = raw.minMarketCapUsd;
  }

  if (typeof raw.autoBuyEnabled === "boolean") {
    overrides.autoBuyEnabled = raw.autoBuyEnabled;
  }

  if (typeof raw.autoBuyFastGrowthEnabled === "boolean") {
    overrides.autoBuyFastGrowthEnabled = raw.autoBuyFastGrowthEnabled;
  }

  if (typeof raw.autoBuyCreatorEnabled === "boolean") {
    overrides.autoBuyCreatorEnabled = raw.autoBuyCreatorEnabled;
  }

  if (isPositiveNumber(raw.autoBuyAmountSol)) {
    overrides.autoBuyAmountSol = raw.autoBuyAmountSol;
  }

  if (Array.isArray(raw.creatorWallets)) {
    const wallets = raw.creatorWallets.filter(
      (wallet): wallet is string => typeof wallet === "string" && isSolanaWalletAddress(wallet),
    );

    if (wallets.length > 0) {
      overrides.creatorWallets = wallets;
    }
  }

  if (Array.isArray(raw.removedCreatorWallets)) {
    const wallets = raw.removedCreatorWallets.filter(
      (wallet): wallet is string => typeof wallet === "string" && isSolanaWalletAddress(wallet),
    );

    if (wallets.length > 0) {
      overrides.removedCreatorWallets = wallets;
    }
  }

  if (isNonNegativeInteger(raw.autoBuyMaxPerDay)) {
    overrides.autoBuyMaxPerDay = raw.autoBuyMaxPerDay;
  }

  if (isNonNegativeNumber(raw.autoBuyMaxMarketCapUsd)) {
    overrides.autoBuyMaxMarketCapUsd = raw.autoBuyMaxMarketCapUsd;
  }

  return overrides;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
