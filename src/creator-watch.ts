import { HttpRequestError, withRetry, type RetryPolicy } from "./retry.js";
import { CreatorWatchStateStore } from "./creator-watch-state-store.js";

const PUMP_FUN_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const PUMP_MINT_SUFFIX = "pump";
const PUMP_CREATE_TYPES = new Set(["create", "createAndBuy"]);
const SIGNATURE_PAGE_LIMIT = 1_000;
const MAX_PAGES_PER_CHECK = 3;
const MAX_TXS_PER_CHECK = 30;
// Requirement: detect a launch within its first 10-20 minutes. A tx stays on
// the first signature page for roughly pageLimit / txRate; the 25-min window
// plus skew margin covers busy wallets (e.g. ~1000 txs / 30 min).
const CREATION_WINDOW_MS = 25 * 60_000;
const CLOCK_SKEW_MARGIN_MS = 2 * 60_000;
const PROCESSED_TTL_MS = 60 * 60_000;

export type CreatorTokenCreation = {
  wallet: string;
  tokenAddress: string;
  signature: string;
  blockTime: number | null;
};

export class CreatorWalletWatcher {
  private readonly processedSignatures = new Map<string, number>();

  constructor(
    private readonly rpcUrl: string,
    private readonly wallets: string[],
    private readonly stateStore: CreatorWatchStateStore,
    private readonly retryPolicy: RetryPolicy,
  ) {}

  async checkAllWallets(): Promise<CreatorTokenCreation[]> {
    const creations: CreatorTokenCreation[] = [];

    for (const wallet of this.wallets) {
      try {
        creations.push(...(await this.checkWallet(wallet)));
      } catch (error) {
        console.error(`[creator-watch] check failed wallet=${shortAddress(wallet)} error=${formatError(error)}`);
      }
    }

    return creations;
  }

  private async checkWallet(wallet: string): Promise<CreatorTokenCreation[]> {
    const windowStartMs = Date.now() - CREATION_WINDOW_MS - CLOCK_SKEW_MARGIN_MS;
    const entries = await this.getSignaturesInWindow(wallet, windowStartMs);
    const fresh: SignatureEntry[] = [];

    for (const entry of entries) {
      if (this.processedSignatures.has(entry.signature)) {
        continue;
      }

      if (entry.err != null) {
        // Failed txs cannot create a token; mark and skip.
        this.processedSignatures.set(entry.signature, Date.now());
        continue;
      }

      fresh.push(entry);
    }

    if (fresh.length > MAX_TXS_PER_CHECK) {
      console.warn(
        `[creator-watch] wallet=${shortAddress(wallet)} ${fresh.length} unchecked txs in the creation window; ` +
          `checking the newest ${MAX_TXS_PER_CHECK} (the rest stay in the window for the next poll)`,
      );
    }

    const creations: CreatorTokenCreation[] = [];

    for (const entry of fresh.slice(0, MAX_TXS_PER_CHECK)) {
      let transaction: ParsedTransaction | null;

      try {
        transaction = await this.getParsedTransaction(entry.signature);
      } catch (error) {
        // One bad tx must not blind the check: leave it unprocessed so the
        // next poll retries it while it stays inside the window.
        console.error(`[creator-watch] tx fetch failed wallet=${shortAddress(wallet)} sig=${entry.signature} error=${formatError(error)}`);
        continue;
      }

      this.processedSignatures.set(entry.signature, Date.now());

      if (transaction === null) {
        continue;
      }

      const mint = findPumpFunCreationMint(transaction, wallet);

      if (mint !== undefined) {
        creations.push({
          wallet,
          tokenAddress: mint,
          signature: entry.signature,
          blockTime: entry.blockTime ?? null,
        });
      }
    }

    // Diagnostic only: the newest signature seen. Detection no longer anchors
    // on it (the time window + in-memory processed set do), but keeping it
    // written preserves the state file as a liveness signal.
    if (entries[0] !== undefined) {
      await this.stateStore.saveLastSignature(wallet, entries[0].signature);
    }

    this.pruneProcessedSignatures();

    return creations.reverse();
  }

  private async getSignaturesInWindow(wallet: string, windowStartMs: number): Promise<SignatureEntry[]> {
    const inWindow: SignatureEntry[] = [];
    let before: string | undefined;

    for (let page = 0; page < MAX_PAGES_PER_CHECK; page += 1) {
      const params: Record<string, unknown> = { limit: SIGNATURE_PAGE_LIMIT };

      if (before !== undefined) {
        params.before = before;
      }

      const result = await this.rpcCall<SignatureEntry[]>("getSignaturesForAddress", [wallet, params]);
      const entries = Array.isArray(result) ? result : [];

      if (entries.length === 0) {
        break;
      }

      for (const entry of entries) {
        if ((entry.blockTime ?? 0) * 1000 >= windowStartMs) {
          inWindow.push(entry);
        }
      }

      const oldest = entries[entries.length - 1];

      if (entries.length < SIGNATURE_PAGE_LIMIT || oldest === undefined || (oldest.blockTime ?? 0) * 1000 < windowStartMs) {
        break;
      }

      before = oldest.signature;
    }

    return inWindow;
  }

  private async getParsedTransaction(signature: string): Promise<ParsedTransaction | null> {
    return this.rpcCall<ParsedTransaction | null>("getParsedTransaction", [
      signature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 },
    ]);
  }

  private async rpcCall<TResult>(method: string, params: unknown[]): Promise<TResult> {
    return withRetry(async () => {
      const response = await fetch(this.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });

      if (!response.ok) {
        throw new HttpRequestError("solana-rpc", response.status, method);
      }

      const body = (await response.json()) as { result?: TResult; error?: { message?: string } };

      if (body.error !== undefined) {
        throw new Error(`solana-rpc ${method} failed: ${body.error.message ?? "unknown RPC error"}`);
      }

      return body.result as TResult;
    }, this.retryPolicy);
  }

  private pruneProcessedSignatures(): void {
    const cutoff = Date.now() - PROCESSED_TTL_MS;

    for (const [signature, seenAt] of this.processedSignatures) {
      if (seenAt < cutoff) {
        this.processedSignatures.delete(signature);
      }
    }
  }
}

function findPumpFunCreationMint(transaction: ParsedTransaction, wallet: string): string | undefined {
  const instructions = collectInstructions(transaction);

  // Classic path: pump.fun create/createAndBuy decoded by the RPC parser.
  for (const instruction of instructions) {
    const mint = getCreationMint(instruction, wallet);

    if (mint !== undefined) {
      return mint;
    }
  }

  // Raw fallback: newer pump.fun launch flows (e.g. token-2022 mints with
  // metadata) come back unparsed. A creation initializes a fresh mint whose
  // address ends in "pump" inside a tx that the wallet signed and that
  // touches the pump.fun program.
  const signedByWallet = (transaction?.transaction?.message?.accountKeys ?? []).some(
    (key) => key.signer === true && key.pubkey === wallet,
  );

  if (!signedByWallet || !instructions.some((instruction) => instruction.programId === PUMP_FUN_PROGRAM_ID)) {
    return undefined;
  }

  for (const instruction of instructions) {
    if (instruction.programId !== TOKEN_2022_PROGRAM_ID || instruction.parsed?.type !== "initializeMint2") {
      continue;
    }

    const mint = instruction.parsed.info?.mint;

    if (typeof mint === "string" && mint.endsWith(PUMP_MINT_SUFFIX)) {
      return mint;
    }
  }

  return undefined;
}

function collectInstructions(transaction: ParsedTransaction): ParsedInstruction[] {
  const topLevel = transaction?.transaction?.message?.instructions ?? [];
  const inner = (transaction?.meta?.innerInstructions ?? []).flatMap((group) => group?.instructions ?? []);

  return [...topLevel, ...inner];
}

function getCreationMint(instruction: ParsedInstruction | undefined, wallet: string): string | undefined {
  if (instruction?.programId !== PUMP_FUN_PROGRAM_ID) {
    return undefined;
  }

  const parsed = instruction.parsed;

  if (parsed === undefined || !PUMP_CREATE_TYPES.has(parsed.type ?? "")) {
    return undefined;
  }

  if (parsed.info?.user !== wallet) {
    return undefined;
  }

  return typeof parsed.info.mint === "string" ? parsed.info.mint : undefined;
}

type SignatureEntry = {
  signature: string;
  blockTime?: number | null;
  err?: unknown;
};

type ParsedInstruction = {
  programId?: string;
  parsed?: {
    type?: string;
    info?: Record<string, unknown>;
  };
};

type ParsedTransaction = {
  transaction?: {
    message?: {
      accountKeys?: { pubkey?: string; signer?: boolean }[];
      instructions?: ParsedInstruction[];
    };
  };
  meta?: {
    innerInstructions?: {
      instructions?: ParsedInstruction[];
    }[];
  };
};

function shortAddress(address: string): string {
  return address.length <= 12 ? address : `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
