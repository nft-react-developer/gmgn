import { createInterface } from "node:readline/promises";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { LogLevel } from "teleproto/extensions/Logger";
import { loadConfig } from "./config.js";

async function main(): Promise<void> {
  const config = loadConfig();

  if (config.autoBuy.apiId === undefined || config.autoBuy.apiHash === undefined) {
    throw new Error("Set TG_API_ID and TG_API_HASH in .env before running this smoke test.");
  }

  const readline = createInterface({ input: process.stdin, output: process.stdout });
  const client = new TelegramClient(
    new StringSession(""),
    config.autoBuy.apiId,
    config.autoBuy.apiHash,
    { connectionRetries: 3 },
  );
  client.setLogLevel(LogLevel.WARN);

  try {
    await client.start({
      phoneNumber: () => readline.question("Phone number (international format, e.g. +34600111222): "),
      phoneCode: async () => readline.question("Code sent by Telegram: "),
      password: async (hint) =>
        readline.question(`2FA password${hint ? ` (hint: ${hint})` : ""}: `),
      onError: async (error) => {
        console.error(`Login error: ${error.message}`);
        return false;
      },
    });

    console.log("\nLogin OK. Paste this into .env as TG_USER_SESSION (keep it secret, it grants full access to your account):\n");
    console.log(client.session.save());
    console.log("");
  } finally {
    readline.close();
    await client.disconnect();
  }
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
