import { loadConfig } from "./config.js";
import { CreatorWalletWatcher } from "./creator-watch.js";
import { CreatorWatchStateStore } from "./creator-watch-state-store.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const rpcUrl = config.creatorWatch.rpcUrl;

  if (config.creatorWatch.wallets.length === 0) {
    throw new Error("WATCHED_CREATOR_WALLETS is empty; add at least one wallet to .env.");
  }

  if (rpcUrl === undefined) {
    throw new Error("SOLANA_RPC_URL is missing; set it in .env.");
  }

  const watcher = new CreatorWalletWatcher(
    rpcUrl,
    config.creatorWatch.wallets,
    new CreatorWatchStateStore(config.creatorWatch.statePath),
    config.retry,
  );

  console.log(`Checking ${config.creatorWatch.wallets.length} creator wallet(s) for new pump.fun creations...`);
  console.log("This smoke test only reads on-chain data: no Telegram alerts and no buys.");

  const creations = await watcher.checkAllWallets();

  if (creations.length === 0) {
    console.log("No new token creations detected.");
    return;
  }

  for (const creation of creations) {
    console.log(
      [
        `wallet=${creation.wallet}`,
        `token=${creation.tokenAddress}`,
        `signature=${creation.signature}`,
        `blockTime=${creation.blockTime ?? "n/a"}`,
      ].join(" "),
    );
  }

  console.log(`Detected ${creations.length} creation(s). In monitor mode these would alert and trigger auto buy.`);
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
