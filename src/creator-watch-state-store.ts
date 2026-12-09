import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type CreatorWatchState = {
  wallets: Record<string, { lastSignature: string | null }>;
};

const EMPTY_STATE: CreatorWatchState = { wallets: {} };

export class CreatorWatchStateStore {
  constructor(private readonly path: string) {}

  async read(): Promise<CreatorWatchState> {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw) as Partial<CreatorWatchState>;

      if (typeof parsed !== "object" || parsed === null || typeof parsed.wallets !== "object" || parsed.wallets === null) {
        return { ...EMPTY_STATE };
      }

      const wallets: CreatorWatchState["wallets"] = {};

      for (const [address, entry] of Object.entries(parsed.wallets)) {
        if (typeof entry === "object" && entry !== null) {
          wallets[address] = {
            lastSignature: typeof entry.lastSignature === "string" ? entry.lastSignature : null,
          };
        }
      }

      return { wallets };
    } catch (error) {
      if (isMissingFile(error)) {
        return { ...EMPTY_STATE };
      }

      throw error;
    }
  }

  async saveLastSignature(wallet: string, signature: string): Promise<void> {
    const state = await this.read();
    state.wallets[wallet] = { lastSignature: signature };
    await this.write(state);
  }

  private async write(state: CreatorWatchState): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmpPath = `${this.path}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.path);
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
