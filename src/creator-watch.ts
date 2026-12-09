import { HttpRequestError, withRetry, type RetryPolicy } from "./retry.js";
import { CreatorWatchStateStore } from "./creator-watch-state-store.js";

const PUMP_FUN_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const SIGNATURE_PAGE_LIMIT = 20;
const MAX_SIGNATURES_PER_CHECK = 10;
const PUMP_CREATE_TYPES = new Set(["create", "createAndBuy"]);

export type CreatorTokenCreation = {
  wallet: string;
  tokenAddress: string;
  signature: string;
  blockTime: number | null;
};

export class CreatorWalletWatcher {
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
    const state = await this.stateStore.read();
    const lastSignature = state.wallets[wallet]?.lastSignature ?? null;
    const signatures = await this.getSignaturesForAddress(wallet);

    if (signatures.length === 0) {
      return [];
    }

    if (lastSignature === null) {
      await this.stateStore.saveLastSignature(wallet, signatures[0]!.signature);
      console.info(
        `[creator-watch] baselined wallet=${shortAddress(wallet)} signatures=${signatures.length}; ` +
          "historical transactions will not alert",
      );
      return [];
    }

    const lastSeenIndex = signatures.findIndex((entry) => entry.signature === lastSignature);
    let fresh = lastSeenIndex === -1 ? signatures.slice(0, MAX_SIGNATURES_PER_CHECK) : signatures.slice(0, lastSeenIndex);

    if (lastSeenIndex === -1) {
      console.warn(
        `[creator-watch] wallet=${shortAddress(wallet)} last seen signature fell off the ${SIGNATURE_PAGE_LIMIT}-tx page; ` +
          `checking only the newest ${MAX_SIGNATURES_PER_CHECK}`,
      );
    }

    if (fresh.length > MAX_SIGNATURES_PER_CHECK) {
      console.warn(`[creator-watch] wallet=${shortAddress(wallet)} ${fresh.length} new signatures; checking the newest ${MAX_SIGNATURES_PER_CHECK}`);
      fresh = fresh.slice(0, MAX_SIGNATURES_PER_CHECK);
    }

    const creations: CreatorTokenCreation[] = [];
    let newestProcessedSignature: string | null = null;

    for (const entry of fresh) {
      if (entry.err != null) {
        newestProcessedSignature = entry.signature;
        continue;
      }

      let transaction: ParsedTransaction | null;

      try {
        transaction = await this.getParsedTransaction(entry.signature);
      } catch (error) {
        console.error(`[creator-watch] tx fetch failed wallet=${shortAddress(wallet)} sig=${entry.signature} error=${formatError(error)}`);
        break;
      }

      newestProcessedSignature = entry.signature;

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

    if (newestProcessedSignature !== null) {
      await this.stateStore.saveLastSignature(wallet, newestProcessedSignature);
    }

    return creations.reverse();
  }

  private async getSignaturesForAddress(address: string): Promise<SignatureEntry[]> {
    const result = await this.rpcCall<SignatureEntry[]>("getSignaturesForAddress", [address, { limit: SIGNATURE_PAGE_LIMIT }]);
    return Array.isArray(result) ? result : [];
  }

  private async getParsedTransaction(signature: string): Promise<ParsedTransaction | null> {
    return this.rpcCall<ParsedTransaction | null>("getParsedTransaction", [
      signature,
      { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 },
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
}

function findPumpFunCreationMint(transaction: ParsedTransaction, wallet: string): string | undefined {
  const instructions = transaction?.transaction?.message?.instructions ?? [];
  const innerInstructions = transaction?.meta?.innerInstructions ?? [];

  for (const instruction of instructions) {
    const mint = getCreationMint(instruction, wallet);

    if (mint !== undefined) {
      return mint;
    }
  }

  for (const inner of innerInstructions) {
    for (const instruction of inner?.instructions ?? []) {
      const mint = getCreationMint(instruction, wallet);

      if (mint !== undefined) {
        return mint;
      }
    }
  }

  return undefined;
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
