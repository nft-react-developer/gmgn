import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { LogLevel } from "teleproto/extensions/Logger";
import type { CustomMessage } from "teleproto/tl/custom/message";
import { loadConfig, getMissingAutoBuyKeys } from "./config.js";
import { findAmountButton } from "./auto-buyer.js";

const BOT_POLL_INTERVAL_MS = 2_000;

async function main(): Promise<void> {
  const config = loadConfig();
  const [tokenAddress, ...flags] = process.argv.slice(2);
  const shouldClick = flags.includes("--click");

  if (tokenAddress === undefined || tokenAddress.startsWith("--")) {
    throw new Error("Usage: node --env-file=.env dist/smoke-auto-buy.js <token-address> [--click]");
  }

  const missingKeys = getMissingAutoBuyKeys(config.autoBuy);

  if (missingKeys.length > 0 || config.autoBuy.apiId === undefined || config.autoBuy.apiHash === undefined || config.autoBuy.session === undefined) {
    throw new Error(`Missing env vars: ${missingKeys.join(", ")}. Run smoke:userbot-login first to get TG_USER_SESSION.`);
  }

  const client = new TelegramClient(
    new StringSession(config.autoBuy.session),
    config.autoBuy.apiId,
    config.autoBuy.apiHash,
    { connectionRetries: 3 },
  );
  client.setLogLevel(LogLevel.WARN);

  try {
    await client.connect();
    console.log(`Connected. Sending ${tokenAddress} to @${config.autoBuy.botUsername}...`);

    const sentMessage = await client.sendMessage(config.autoBuy.botUsername, { message: tokenAddress });
    const summary = await waitForSummary(client, config.autoBuy.botUsername, sentMessage.id, config.autoBuy.responseTimeoutMs);

    if (summary === undefined) {
      throw new Error(`No summary with buttons from @${config.autoBuy.botUsername} within ${config.autoBuy.responseTimeoutMs}ms.`);
    }

    console.log("\n--- Bot summary ---");
    console.log(summary.message);
    console.log("--- Buttons ---");
    console.log(describeButtons(summary) || "none");

    const button = findAmountButton(summary, config.autoBuy.amountSol);

    if (button === undefined) {
      console.log(`\nNo "${config.autoBuy.amountSol} SOL" button found; nothing clicked.`);
      return;
    }

    if (!shouldClick) {
      console.log(`\nFound "${button.text}" button. Re-run with --click to press it (REAL BUY).`);
      return;
    }

    console.log(`\nClicking "${button.text}" (REAL BUY)...`);
    await button.click({});
    console.log("Button clicked.");
  } finally {
    await client.disconnect();
  }
}

async function waitForSummary(
  client: TelegramClient,
  botUsername: string,
  afterMessageId: number,
  timeoutMs: number,
): Promise<CustomMessage | undefined> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const messages = await client.getMessages(botUsername, { limit: 10 });

    for (const message of messages) {
      const candidate = message as CustomMessage;

      if (candidate.id > afterMessageId && (candidate.buttons?.length ?? 0) > 0) {
        return candidate;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, BOT_POLL_INTERVAL_MS));
  }

  return undefined;
}

function describeButtons(message: CustomMessage): string {
  const labels: string[] = [];

  for (const row of message.buttons ?? []) {
    for (const button of row) {
      labels.push(button.text);
    }
  }

  return labels.join(" | ");
}

main().catch((error: unknown) => {
  if (error instanceof Error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }

  console.error("Unknown fatal error");
  process.exitCode = 1;
});
