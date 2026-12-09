import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { LogLevel } from "teleproto/extensions/Logger";
import type { CustomMessage } from "teleproto/tl/custom/message";
import type { MessageButton } from "teleproto/tl/custom/messageButton";
import { getMissingAutoBuyKeys, type AutoBuyConfig } from "./config.js";
import { AutoBuyStateStore } from "./auto-buy-state-store.js";

export type AutoBuyStatus = "bought" | "disabled" | "limit_reached" | "failed";

export type AutoBuyOutcome = {
  status: AutoBuyStatus;
  detail: string;
};

const BOT_POLL_INTERVAL_MS = 2_000;
const CONFIRMATION_TIMEOUT_MS = 15_000;

export class AutoBuyer {
  private client: TelegramClient | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: AutoBuyConfig,
    private readonly stateStore: AutoBuyStateStore,
  ) {}

  async maybeBuy(tokenAddress: string): Promise<AutoBuyOutcome> {
    if (!this.config.enabled) {
      return { status: "disabled", detail: "auto_buy is off" };
    }

    const run = this.queue.then(() => this.buy(tokenAddress));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async buy(tokenAddress: string): Promise<AutoBuyOutcome> {
    try {
      const dailyState = await this.stateStore.readToday();

      if (dailyState.count >= this.config.maxPerDay) {
        return {
          status: "limit_reached",
          detail: `daily limit reached (${dailyState.count}/${this.config.maxPerDay} buys today)`,
        };
      }

      const client = await this.ensureClient();
      const sentMessage = await client.sendMessage(this.config.botUsername, { message: tokenAddress });

      const summary = await this.waitForBotMessage(
        client,
        sentMessage.id,
        this.config.responseTimeoutMs,
        (message) => findAmountButton(message, this.config.amountSol) !== undefined,
      );

      if (summary === undefined) {
        return {
          status: "failed",
          detail: `no summary with a "${this.config.amountSol} SOL" button within ${this.config.responseTimeoutMs}ms; last bot buttons: ${await this.describeRecentButtons(client)}`,
        };
      }

      const button = findAmountButton(summary, this.config.amountSol);

      if (button === undefined) {
        return { status: "failed", detail: "amount button disappeared before clicking" };
      }

      await button.click({});

      const nextState = await this.stateStore.incrementToday();
      const confirmation = await this.waitForBotMessage(
        client,
        summary.id,
        CONFIRMATION_TIMEOUT_MS,
        () => true,
      );

      return {
        status: "bought",
        detail: [
          `clicked "${button.text}" on @${this.config.botUsername} (${nextState.count}/${this.config.maxPerDay} buys today)`,
          confirmation === undefined ? "no confirmation message from the bot" : `bot replied: ${truncate(confirmation.message, 200)}`,
        ].join(" | "),
      };
    } catch (error) {
      return { status: "failed", detail: formatError(error) };
    }
  }

  private async ensureClient(): Promise<TelegramClient> {
    if (this.client === undefined) {
      const missingKeys = getMissingAutoBuyKeys(this.config);

      if (missingKeys.length > 0 || this.config.apiId === undefined || this.config.apiHash === undefined || this.config.session === undefined) {
        throw new Error(`Missing env vars for auto buy: ${missingKeys.join(", ")}`);
      }

      const client = new TelegramClient(
        new StringSession(this.config.session),
        this.config.apiId,
        this.config.apiHash,
        { connectionRetries: 3 },
      );
      client.setLogLevel(LogLevel.WARN);
      this.client = client;
    }

    if (this.client.connected !== true) {
      await this.client.connect();
    }

    return this.client;
  }

  private async waitForBotMessage(
    client: TelegramClient,
    afterMessageId: number,
    timeoutMs: number,
    predicate: (message: CustomMessage) => boolean,
  ): Promise<CustomMessage | undefined> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const messages = await client.getMessages(this.config.botUsername, { limit: 10 });

      for (const message of messages) {
        if (message.id > afterMessageId && predicate(message as CustomMessage)) {
          return message as CustomMessage;
        }
      }

      await sleep(BOT_POLL_INTERVAL_MS);
    }

    return undefined;
  }

  private async describeRecentButtons(client: TelegramClient): Promise<string> {
    try {
      const messages = await client.getMessages(this.config.botUsername, { limit: 5 });
      const labels: string[] = [];

      for (const message of messages) {
        for (const row of (message as CustomMessage).buttons ?? []) {
          for (const button of row) {
            labels.push(button.text);
          }
        }
      }

      return labels.length === 0 ? "none" : labels.slice(0, 20).join(", ");
    } catch {
      return "unknown";
    }
  }
}

export function findAmountButton(message: CustomMessage, amountSol: number): MessageButton | undefined {
  const target = normalizeButtonText(`${amountSol} SOL`);

  for (const row of (message as CustomMessage).buttons ?? []) {
    for (const button of row) {
      if (matchesAmountButton(normalizeButtonText(button.text), target)) {
        return button;
      }
    }
  }

  return undefined;
}

function matchesAmountButton(normalizedText: string, target: string): boolean {
  // Trojan renders buy buttons as "Buy 0.5 SOL" (or decorated variants like
  // "✅ 0.3 SOL ✏️" that normalization already strips). Accept an optional
  // leading "buy" so both shapes match, while "Sell 0.5 SOL" never does.
  return normalizedText === target || (normalizedText.startsWith("buy") && normalizedText.slice(3) === target);
}

function normalizeButtonText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9.]/g, "");
}

function truncate(text: string, maxLength: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length <= maxLength ? singleLine : `${singleLine.slice(0, maxLength)}…`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
