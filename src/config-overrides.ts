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
};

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
