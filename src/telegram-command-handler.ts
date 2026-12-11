import { isTrendingChain, type AppConfig, type TrendingChain } from "./config.js";
import { ConfigOverridesStore, isSolanaWalletAddress } from "./config-overrides.js";
import { AutoBuyStateStore } from "./auto-buy-state-store.js";
import type { TelegramBotCommand, TelegramMessage, TelegramUpdate } from "./telegram-notifier.js";
import { TelegramNotifier, buildAddressCodeMessage } from "./telegram-notifier.js";
import {
  TokenPerformanceService,
  formatAnalysisMessage,
  formatAnalysisTelegramMessage,
  parseTrackHours,
} from "./token-performance-service.js";
import { isTokenLabel } from "./token-performance-store.js";

export const TELEGRAM_BOT_COMMANDS: TelegramBotCommand[] = [
  { command: "status", description: "Show monitor status and active filters" },
  { command: "config", description: "Show or set filters (min holders, min market cap, auto buy)" },
  { command: "analyze", description: "Analyze a token address against current filters" },
  { command: "track", description: "Track a token performance window" },
  { command: "missed", description: "Save a missed token false negative" },
  { command: "label", description: "Label a token as good, bad, or noise" },
  { command: "review", description: "Review saved token performance data" },
  { command: "help", description: "Show available commands" },
];

type ConfigKey = "min_holders" | "min_mc" | "amount_sol" | "max_buys_day" | "max_mc";

const CONFIG_CALLBACK_PREFIX = "config:set:";
const CONFIG_TOGGLE_CALLBACK = "config:toggle:auto_buy";
const CONFIG_TOGGLE_FAST_GROWTH_CALLBACK = "config:toggle:auto_buy_fast_growth";
const CONFIG_TOGGLE_CREATOR_CALLBACK = "config:toggle:auto_buy_creator";
const CONFIG_CREATOR_WALLETS_CALLBACK = "config:creator_wallets";
const CONFIG_CREATOR_WALLETS_REMOVE_CALLBACK = "config:creator_wallets_remove";
const CONFIG_RESET_BUYS_CALLBACK = "config:reset_buys_day";

const CONFIG_KEY_LABELS: Record<ConfigKey, string> = {
  min_holders: "min holders",
  min_mc: "min market cap (USD)",
  amount_sol: "buy amount (SOL, must match a fixed Trojan button like 0.3, 0.5 or 1)",
  max_buys_day: "max auto-buy operations per day",
  max_mc: "max market cap for auto buy (USD, accepts 750k / 1M)",
};

export class TelegramCommandHandler {
  private nextUpdateId: number | undefined;
  private pendingConfigKey: ConfigKey | undefined;
  private pendingWalletAdd = false;
  private pendingWalletRemove = false;

  constructor(
    private readonly telegram: TelegramNotifier,
    private readonly config: AppConfig,
    private readonly tokenPerformance: TokenPerformanceService,
    private readonly configOverrides: ConfigOverridesStore,
    private readonly autoBuyState: AutoBuyStateStore,
  ) {}

  async discardPendingUpdates(): Promise<void> {
    const updates = await this.telegram.getUpdates();
    this.advanceOffset(updates);
  }

  async handlePendingCommands(): Promise<void> {
    const updates = await this.telegram.getUpdates(this.nextUpdateId);
    this.advanceOffset(updates);

    for (const update of updates) {
      if (update.callback_query !== undefined) {
        try {
          await this.handleCallbackQuery(update.callback_query);
        } catch (error) {
          await this.telegram.sendMessage(`Command failed: ${formatError(error)}`);
        }

        continue;
      }

      const message = update.message;

      if (message?.text === undefined) {
        continue;
      }

      if (!this.isAllowedChat(message.chat.id)) {
        continue;
      }

      try {
        if (message.text.startsWith("/")) {
          await this.handleAllowedCommand(message.text);
        } else {
          await this.handlePendingConfigInput(message.text);
        }
      } catch (error) {
        await this.telegram.sendMessage(`Command failed: ${formatError(error)}`);
      }
    }
  }

  private advanceOffset(updates: TelegramUpdate[]): void {
    for (const update of updates) {
      this.nextUpdateId = Math.max(this.nextUpdateId ?? 0, update.update_id + 1);
    }
  }

  private isAllowedChat(chatId: number | string): boolean {
    return String(chatId) === this.config.telegram.chatId;
  }

  private async handleAllowedCommand(text: string): Promise<void> {
    if (!text.startsWith("/")) {
      return;
    }

    const parts = text.trim().split(/\s+/);
    const command = parts[0]?.split("@")[0]?.toLowerCase();
    const args = parts.slice(1);

    if (command === "/status") {
      await this.telegram.sendMessage(buildStatusMessage(this.config));
      return;
    }

    if (command === "/config") {
      await this.handleConfig(args);
      return;
    }

    if (command === "/cancel") {
      if (this.pendingConfigKey !== undefined || this.pendingWalletAdd || this.pendingWalletRemove) {
        this.pendingConfigKey = undefined;
        this.pendingWalletAdd = false;
        this.pendingWalletRemove = false;
        await this.telegram.sendMessage("Config input cancelled.");
      }

      return;
    }

    if (command === "/analyze") {
      await this.handleAnalyze(args);
      return;
    }

    if (command === "/track") {
      await this.handleTrack(args);
      return;
    }

    if (command === "/missed") {
      await this.handleMissed(args);
      return;
    }

    if (command === "/label") {
      await this.handleLabel(args);
      return;
    }

    if (command === "/review") {
      await this.telegram.sendMessage(await this.tokenPerformance.formatReviewMessage());
      return;
    }

    if (command === "/help") {
      await this.telegram.sendMessage(buildHelpMessage());
    }
  }

  private async handleConfig(args: string[]): Promise<void> {
    if (args.length === 0) {
      const buysToday = await this.autoBuyState.readToday();
      await this.telegram.sendMessage(buildConfigMessage(this.config, buysToday.count));
      return;
    }

    const [action, key, rawValue] = args;

    if (action === "auto_buy") {
      await this.handleAutoBuyCommand(key);
      return;
    }

    if (action === "fast_growth_buy") {
      await this.handleAutoBuyModeCommand("fast_growth_buy", key);
      return;
    }

    if (action === "creator_buy") {
      await this.handleAutoBuyModeCommand("creator_buy", key);
      return;
    }

    if (action === "reset_buys") {
      await this.handleResetBuys();
      return;
    }

    if (action !== "set" || key === undefined || rawValue === undefined) {
      await this.telegram.sendMessage(
        "Usage: /config | /config set min_holders <n> | /config set min_mc <usd> | /config set amount_sol <sol, e.g. 0.5> | /config set max_buys_day <n> | /config set max_mc <usd, e.g. 750k or 1M> | /config auto_buy on|off | /config fast_growth_buy on|off | /config creator_buy on|off | /config reset_buys",
      );
      return;
    }

    if (!isConfigKey(key)) {
      await this.telegram.sendMessage(`Unknown config key: ${key}. Supported keys: min_holders, min_mc, amount_sol, max_buys_day, max_mc.`);
      return;
    }

    const value = parseConfigValue(key, rawValue);

    if (value === undefined) {
      await this.telegram.sendMessage(`Invalid value: ${rawValue}. ${configValueHint(key)}`);
      return;
    }

    await this.applyConfigValue(key, value);
  }

  private async handleAutoBuyCommand(value: string | undefined): Promise<void> {
    if (value !== "on" && value !== "off") {
      await this.telegram.sendMessage("Usage: /config auto_buy on|off");
      return;
    }

    await this.applyAutoBuyEnabled(value === "on");
  }

  private async handleAutoBuyModeCommand(mode: "fast_growth_buy" | "creator_buy", value: string | undefined): Promise<void> {
    if (value !== "on" && value !== "off") {
      await this.telegram.sendMessage(`Usage: /config ${mode} on|off`);
      return;
    }

    if (mode === "fast_growth_buy") {
      await this.applyAutoBuyModeFlag("fastGrowthEnabled", "autoBuyFastGrowthEnabled", value === "on", "fast_growth_buy");
      return;
    }

    await this.applyAutoBuyModeFlag("creatorEnabled", "autoBuyCreatorEnabled", value === "on", "creator_buy");
  }

  private async applyAutoBuyModeFlag(
    configKey: "fastGrowthEnabled" | "creatorEnabled",
    overrideKey: "autoBuyFastGrowthEnabled" | "autoBuyCreatorEnabled",
    enabled: boolean,
    label: string,
  ): Promise<void> {
    const overrides = await this.configOverrides.read();

    this.config.autoBuy[configKey] = enabled;
    overrides[overrideKey] = enabled;

    await this.configOverrides.write(overrides);
    await this.telegram.sendMessage(
      [
        `Config updated: ${label}=${enabled ? "on" : "off"} (master auto_buy is ${this.config.autoBuy.enabled ? "on" : "off"}).`,
        `Applies from the next alert and persists in ${this.config.configOverrides.storePath}.`,
        enabled ? "⚠️ Real buys will be executed with the Trojan wallet when this mode alerts." : "",
      ].filter((line) => line.length > 0).join("\n"),
    );
  }

  private async applyAutoBuyEnabled(enabled: boolean): Promise<void> {
    const overrides = await this.configOverrides.read();

    this.config.autoBuy.enabled = enabled;
    overrides.autoBuyEnabled = enabled;

    await this.configOverrides.write(overrides);
    await this.telegram.sendMessage(
      [
        `Config updated: auto_buy=${enabled ? "on" : "off"} (amount ${this.config.autoBuy.amountSol} SOL, max ${this.config.autoBuy.maxPerDay}/day, bot @${this.config.autoBuy.botUsername}).`,
        `Applies from the next alert and persists in ${this.config.configOverrides.storePath}.`,
        enabled ? "⚠️ Real buys will be executed with the Trojan wallet on the next first-time alert." : "",
      ].filter((line) => line.length > 0).join("\n"),
    );
  }

  private async handleResetBuys(): Promise<void> {
    const state = await this.autoBuyState.resetToday();

    await this.telegram.sendMessage(
      `Daily buy counter reset: ${state.count}/${this.config.autoBuy.maxPerDay} buys today (UTC day ${state.day}). Auto buy can buy again from the next alert.`,
    );
  }

  private async handleCreatorWalletsCommand(): Promise<void> {
    this.pendingConfigKey = undefined;
    this.pendingWalletAdd = true;
    this.pendingWalletRemove = false;

    const lines = this.config.creatorWatch.wallets.map(
      (wallet, index) => `${index + 1}. ${shortAddress(wallet)}`,
    );

    await this.telegram.sendMessage(
      [
        "📝 Watched creator wallets:",
        ...(lines.length > 0 ? lines : ["(none yet)"]),
        "",
        this.config.creatorWatch.rpcUrl === undefined
          ? "⚠️ SOLANA_RPC_URL is not configured: wallets added here will be saved but not checked until you set it in .env and restart."
          : "Send a Solana wallet address to add it, or /cancel. New wallets only alert on creations after being added.",
      ].join("\n"),
    );
  }

  private async handleWalletAddressInput(text: string): Promise<void> {
    const wallet = text.trim();

    if (!isSolanaWalletAddress(wallet)) {
      await this.telegram.sendMessage(
        `Invalid Solana address: ${wallet}. Expected 32-44 base58 characters (no 0, O, I or l). Try again or /cancel.`,
      );
      return;
    }

    if (this.config.creatorWatch.wallets.includes(wallet)) {
      this.pendingWalletAdd = false;
      this.pendingWalletRemove = false;
      await this.telegram.sendMessage(`Wallet ${shortAddress(wallet)} is already watched.`);
      return;
    }

    const overrides = await this.configOverrides.read();

    this.config.creatorWatch.wallets.push(wallet);
    overrides.creatorWallets = [...(overrides.creatorWallets ?? []), wallet];
    overrides.removedCreatorWallets = (overrides.removedCreatorWallets ?? []).filter((entry) => entry !== wallet);

    await this.configOverrides.write(overrides);
    this.pendingWalletAdd = false;

    await this.telegram.sendMessage(
      [
        `✅ Added wallet ${shortAddress(wallet)}. It is checked from the next poll and persists in ${this.config.configOverrides.storePath}.`,
        "",
        `Watched creator wallets (${this.config.creatorWatch.wallets.length}):`,
        ...this.config.creatorWatch.wallets.map((entry, index) => `${index + 1}. ${shortAddress(entry)}`),
      ].join("\n"),
    );
  }

  private async handleRemoveWalletCommand(): Promise<void> {
    this.pendingConfigKey = undefined;
    this.pendingWalletAdd = false;

    if (this.config.creatorWatch.wallets.length === 0) {
      this.pendingWalletRemove = false;
      await this.telegram.sendMessage("No watched creator wallets to remove.");
      return;
    }

    this.pendingWalletRemove = true;

    await this.telegram.sendMessage(
      [
        "🗑 Watched creator wallets:",
        ...this.config.creatorWatch.wallets.map((wallet, index) => `${index + 1}. ${shortAddress(wallet)}`),
        "",
        `Send the number (1-${this.config.creatorWatch.wallets.length}) of the wallet to remove, or /cancel.`,
      ].join("\n"),
    );
  }

  private async handleWalletRemoveInput(text: string): Promise<void> {
    const position = Number(text.trim());
    const wallets = this.config.creatorWatch.wallets;

    if (!Number.isInteger(position) || position < 1 || position > wallets.length) {
      await this.telegram.sendMessage(`Invalid number: ${text.trim()}. Send a number between 1 and ${wallets.length}, or /cancel.`);
      return;
    }

    const removed = wallets[position - 1];

    if (removed === undefined) {
      await this.telegram.sendMessage(`Invalid number: ${text.trim()}. Send a number between 1 and ${wallets.length}, or /cancel.`);
      return;
    }

    wallets.splice(position - 1, 1);

    const overrides = await this.configOverrides.read();

    overrides.creatorWallets = (overrides.creatorWallets ?? []).filter((entry) => entry !== removed);
    // Deny-list so the wallet does not come back from WATCHED_CREATOR_WALLETS on restart.
    overrides.removedCreatorWallets = [...new Set([...(overrides.removedCreatorWallets ?? []), removed])];

    await this.configOverrides.write(overrides);
    this.pendingWalletRemove = false;

    await this.telegram.sendMessage(
      [
        `✅ Removed wallet ${shortAddress(removed)}. It stops being checked from the next poll and stays removed across restarts.`,
        "",
        `Watched creator wallets (${wallets.length}):`,
        ...(wallets.length > 0
          ? wallets.map((entry, index) => `${index + 1}. ${shortAddress(entry)}`)
          : ["(none)"]),
      ].join("\n"),
    );
  }

  private async handleCallbackQuery(query: NonNullable<TelegramUpdate["callback_query"]>): Promise<void> {
    const chatId = query.message?.chat.id;

    if (chatId === undefined || !this.isAllowedChat(chatId)) {
      return;
    }

    await this.telegram.answerCallbackQuery(query.id);

    if (query.data === CONFIG_TOGGLE_CALLBACK) {
      await this.applyAutoBuyEnabled(!this.config.autoBuy.enabled);
      return;
    }

    if (query.data === CONFIG_TOGGLE_FAST_GROWTH_CALLBACK) {
      await this.applyAutoBuyModeFlag(
        "fastGrowthEnabled",
        "autoBuyFastGrowthEnabled",
        !this.config.autoBuy.fastGrowthEnabled,
        "fast_growth_buy",
      );
      return;
    }

    if (query.data === CONFIG_TOGGLE_CREATOR_CALLBACK) {
      await this.applyAutoBuyModeFlag(
        "creatorEnabled",
        "autoBuyCreatorEnabled",
        !this.config.autoBuy.creatorEnabled,
        "creator_buy",
      );
      return;
    }

    if (query.data === CONFIG_CREATOR_WALLETS_CALLBACK) {
      await this.handleCreatorWalletsCommand();
      return;
    }

    if (query.data === CONFIG_CREATOR_WALLETS_REMOVE_CALLBACK) {
      await this.handleRemoveWalletCommand();
      return;
    }

    if (query.data === CONFIG_RESET_BUYS_CALLBACK) {
      await this.handleResetBuys();
      return;
    }

    if (query.data === undefined || !query.data.startsWith(CONFIG_CALLBACK_PREFIX)) {
      return;
    }

    const key = query.data.slice(CONFIG_CALLBACK_PREFIX.length);

    if (!isConfigKey(key)) {
      return;
    }

    this.pendingConfigKey = key;
    this.pendingWalletAdd = false;
    this.pendingWalletRemove = false;
    await this.telegram.sendMessage(`Send the new ${CONFIG_KEY_LABELS[key]} value (${configValueHint(key)}), or /cancel.`);
  }

  private async handlePendingConfigInput(text: string): Promise<void> {
    if (this.pendingWalletAdd) {
      await this.handleWalletAddressInput(text);
      return;
    }

    if (this.pendingWalletRemove) {
      await this.handleWalletRemoveInput(text);
      return;
    }

    if (this.pendingConfigKey === undefined) {
      return;
    }

    const value = parseConfigValue(this.pendingConfigKey, text.trim());

    if (value === undefined) {
      await this.telegram.sendMessage(`Invalid value: ${text}. ${configValueHint(this.pendingConfigKey)}, or /cancel.`);
      return;
    }

    const key = this.pendingConfigKey;
    this.pendingConfigKey = undefined;
    await this.applyConfigValue(key, value);
  }

  private async applyConfigValue(key: ConfigKey, value: number): Promise<void> {
    const overrides = await this.configOverrides.read();

    if (key === "min_holders") {
      this.config.fastGrowth.minHolderCount = value;
      overrides.minHolderCount = value;
    } else if (key === "min_mc") {
      this.config.fastGrowth.minMarketCapUsd = value;
      overrides.minMarketCapUsd = value;
    } else if (key === "amount_sol") {
      this.config.autoBuy.amountSol = value;
      overrides.autoBuyAmountSol = value;
    } else if (key === "max_buys_day") {
      this.config.autoBuy.maxPerDay = value;
      overrides.autoBuyMaxPerDay = value;
    } else {
      this.config.autoBuy.maxMarketCapUsd = value;
      overrides.autoBuyMaxMarketCapUsd = value;
    }

    await this.configOverrides.write(overrides);
    await this.telegram.sendMessage(
      [
        `Config updated: min_holders=${this.config.fastGrowth.minHolderCount}, min_mc=$${this.config.fastGrowth.minMarketCapUsd}, amount_sol=${this.config.autoBuy.amountSol}, max_buys_day=${this.config.autoBuy.maxPerDay}, max_mc=${this.config.autoBuy.maxMarketCapUsd === 0 ? "off" : `$${formatCompactUsd(this.config.autoBuy.maxMarketCapUsd)}`}.`,
        `Applies from the next poll and persists in ${this.config.configOverrides.storePath}.`,
      ].join("\n"),
    );
  }

  private async handleAnalyze(args: string[]): Promise<void> {
    const address = args[0];
    const chain = parseOptionalChain(args[1], this.config.trending.chain);

    if (address === undefined || chain === undefined) {
      await this.telegram.sendMessage("Usage: /analyze <token-address> [chain]");
      return;
    }

    const analysis = await this.tokenPerformance.analyze(address, "analyze-command", chain);
    await this.telegram.sendMessage(formatAnalysisTelegramMessage("🔎 Token analysis", analysis));
  }

  private async handleTrack(args: string[]): Promise<void> {
    const address = args[0];

    const chainArg = isTrendingChainValue(args[1]) ? args[1] : args[2];
    const chain = parseOptionalChain(chainArg, this.config.trending.chain);

    if (address === undefined || chain === undefined) {
      await this.telegram.sendMessage("Usage: /track <token-address> [hours] [chain]");
      return;
    }

    const hours = isTrendingChainValue(args[1]) ? this.config.analytics.defaultTrackHours : parseTrackHours(args[1], this.config.analytics.defaultTrackHours);
    const analysis = await this.tokenPerformance.track(address, hours, chain);
    const text = [
      `Tracking ${chain}:${shortAddress(address)} for ${hours}h.`,
      `Data will be saved in ${this.config.analytics.storePath}.`,
      "",
      formatAnalysisMessage("Initial analysis", analysis),
    ].join("\n");

    await this.telegram.sendMessage(buildAddressCodeMessage(text, [address, analysis.token.address]));
  }

  private async handleMissed(args: string[]): Promise<void> {
    const address = args[0];
    const chain = parseOptionalChain(args[1], this.config.trending.chain);

    if (address === undefined || chain === undefined) {
      await this.telegram.sendMessage("Usage: /missed <token-address> [chain]");
      return;
    }

    const analysis = await this.tokenPerformance.markMissed(address, chain);
    await this.telegram.sendMessage(formatAnalysisTelegramMessage("📌 Missed token saved", analysis));
  }

  private async handleLabel(args: string[]): Promise<void> {
    const address = args[0];
    const label = args[1];
    const chain = parseOptionalChain(args[2], this.config.trending.chain);

    if (address === undefined || !isTokenLabel(label) || chain === undefined) {
      await this.telegram.sendMessage("Usage: /label <token-address> good|bad|noise [chain]");
      return;
    }

    await this.tokenPerformance.label(address, label, chain);
    await this.telegram.sendMessage(`Saved label ${label} for ${chain}:${shortAddress(address)}.`);
  }
}

function buildStatusMessage(config: AppConfig): string {
  return [
    "GMGN monitor status: running",
    `Trending: ${config.trending.profiles.map(formatTrendingProfile).join(" | ")}`,
    `Poll interval: ${config.monitor.pollIntervalMs}ms`,
    `Min volume: $${config.fastGrowth.minVolumeUsd}`,
    `Min swaps: ${config.fastGrowth.minSwaps}`,
    `Min holders: ${config.fastGrowth.minHolderCount}`,
    `Min market cap: $${config.fastGrowth.minMarketCapUsd}`,
    `Analytics store: ${config.analytics.storePath}`,
  ].join("\n");
}

function buildConfigMessage(config: AppConfig, buysToday: number): TelegramMessage {
  return {
    text: [
      "⚙️ Current alert filters:",
      `• Min holders: ${config.fastGrowth.minHolderCount === 0 ? "off" : config.fastGrowth.minHolderCount}`,
      `• Min market cap: ${config.fastGrowth.minMarketCapUsd === 0 ? "off" : `$${formatCompactUsd(config.fastGrowth.minMarketCapUsd)}`}`,
      `• Auto buy: ${config.autoBuy.enabled ? "on 🤖" : "off"} (${config.autoBuy.amountSol} SOL, ${buysToday}/${config.autoBuy.maxPerDay} buys today, max MC ${config.autoBuy.maxMarketCapUsd === 0 ? "off" : `$${formatCompactUsd(config.autoBuy.maxMarketCapUsd)}`}, bot @${config.autoBuy.botUsername})`,
      `• Fast-growth buy: ${config.autoBuy.fastGrowthEnabled ? "on" : "off"}`,
      `• Creator buy: ${config.autoBuy.creatorEnabled ? "on" : "off"}`,
      `• Creator wallets: ${config.creatorWatch.wallets.length}`,
      "",
      "Tap a button to change a value, or use /config set min_holders <n> | /config set min_mc <usd> | /config set amount_sol <sol, e.g. 0.5> | /config set max_buys_day <n> | /config set max_mc <usd, e.g. 750k or 1M> | /config auto_buy on|off | /config fast_growth_buy on|off | /config creator_buy on|off | /config reset_buys",
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Set min holders", callback_data: `${CONFIG_CALLBACK_PREFIX}min_holders` },
          { text: "Set min MC", callback_data: `${CONFIG_CALLBACK_PREFIX}min_mc` },
        ],
        [
          { text: "Set max buys/day", callback_data: `${CONFIG_CALLBACK_PREFIX}max_buys_day` },
          { text: "Set max MC (buy)", callback_data: `${CONFIG_CALLBACK_PREFIX}max_mc` },
          { text: "Set buy amount", callback_data: `${CONFIG_CALLBACK_PREFIX}amount_sol` },
        ],
        [
          { text: config.autoBuy.enabled ? "Turn auto buy OFF" : "Turn auto buy ON", callback_data: CONFIG_TOGGLE_CALLBACK },
        ],
        [
          { text: config.autoBuy.fastGrowthEnabled ? "Fast-growth buy OFF" : "Fast-growth buy ON", callback_data: CONFIG_TOGGLE_FAST_GROWTH_CALLBACK },
          { text: config.autoBuy.creatorEnabled ? "Creator buy OFF" : "Creator buy ON", callback_data: CONFIG_TOGGLE_CREATOR_CALLBACK },
        ],
        [
          { text: `Watched wallets (${config.creatorWatch.wallets.length})`, callback_data: CONFIG_CREATOR_WALLETS_CALLBACK },
          { text: "Remove wallet", callback_data: CONFIG_CREATOR_WALLETS_REMOVE_CALLBACK },
        ],
        [
          { text: `Reset buys today (${buysToday}/${config.autoBuy.maxPerDay})`, callback_data: CONFIG_RESET_BUYS_CALLBACK },
        ],
      ],
    },
  };
}

function isConfigKey(value: string): value is ConfigKey {
  return value === "min_holders" || value === "min_mc" || value === "amount_sol" || value === "max_buys_day" || value === "max_mc";
}

function parseConfigValue(key: ConfigKey, rawValue: string): number | undefined {
  if (key === "max_mc") {
    return parseCompactUsd(rawValue);
  }

  if (key === "amount_sol") {
    const value = Number(rawValue);
    return Number.isFinite(value) && value > 0 && value <= 100 ? value : undefined;
  }

  const value = Number(rawValue);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function configValueHint(key: ConfigKey): string {
  if (key === "max_mc") {
    return "Expected a non-negative USD amount, plain (500000) or compact (750k, 1M); 0 disables the max";
  }

  if (key === "amount_sol") {
    return "Expected a positive SOL amount up to 100 that matches a fixed Trojan button (e.g. 0.3, 0.5, 1)";
  }

  return `Expected a non-negative integer${key === "max_buys_day" ? ", 0 blocks all buys" : ", 0 disables the filter"}`;
}

export function parseCompactUsd(rawValue: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(rawValue.trim());

  if (match === null) {
    return undefined;
  }

  const amount = Number(match[1]);
  const suffix = (match[2] ?? "").toLowerCase();
  const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const value = amount * multiplier;

  return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function formatCompactUsd(value: number): string {
  return Intl.NumberFormat("en", {
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function buildHelpMessage(): string {
  return [
    "Available commands:",
    ...TELEGRAM_BOT_COMMANDS.map((command) => `/${command.command} - ${command.description}`),
  ].join("\n");
}

function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }

  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function formatConfiguredLaunchpads(platforms: string[]): string {
  return platforms.length === 0 ? "all platforms" : platforms.join(", ");
}

function formatTrendingProfile(profile: AppConfig["trending"]["profiles"][number]): string {
  return `${profile.chain} ${profile.interval} ${formatConfiguredLaunchpads(profile.launchpadPlatforms)}`;
}

function parseOptionalChain(value: string | undefined, fallback: TrendingChain): TrendingChain | undefined {
  if (value === undefined) {
    return fallback;
  }

  const normalized = value.toLowerCase();
  return isTrendingChain(normalized) ? normalized : undefined;
}

function isTrendingChainValue(value: string | undefined): boolean {
  return value !== undefined && isTrendingChain(value.toLowerCase());
}
