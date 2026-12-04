import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type AutoBuyDailyState = {
  day: string;
  count: number;
};

export class AutoBuyStateStore {
  constructor(private readonly path: string) {}

  async readToday(now = new Date()): Promise<AutoBuyDailyState> {
    const today = toDayKey(now);

    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw) as Partial<AutoBuyDailyState>;

      if (parsed.day === today && isNonNegativeInteger(parsed.count)) {
        return { day: today, count: parsed.count };
      }

      return { day: today, count: 0 };
    } catch (error) {
      if (isMissingFile(error)) {
        return { day: today, count: 0 };
      }

      throw error;
    }
  }

  async incrementToday(now = new Date()): Promise<AutoBuyDailyState> {
    const state = await this.readToday(now);
    const next: AutoBuyDailyState = { day: state.day, count: state.count + 1 };

    await this.write(next);

    return next;
  }

  async resetToday(now = new Date()): Promise<AutoBuyDailyState> {
    const next: AutoBuyDailyState = { day: toDayKey(now), count: 0 };

    await this.write(next);

    return next;
  }

  private async write(state: AutoBuyDailyState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmpPath = `${this.path}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.path);
  }
}

export function toDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
