# GMGN Monitor Product

This product is a Telegram alert bot for discovering early memecoin momentum surfaced by GMGN. It defaults to Solana/Pump.fun and can monitor multiple supported chains in one process, such as Solana plus Robinhood Chain.

## Product goal

Help a trader notice fast-moving launchpad or chain-specific tokens early enough to review them manually before the opportunity disappears.

## Target user

A discretionary memecoin trader who wants Telegram alerts for tokens that show unusual activity, but still makes the final trading decision manually.

## Current value proposition

The bot reduces manual scanning by combining:

- GMGN trending rank data;
- Pump.fun / launchpad source validation;
- liquidity, volume, and swap thresholds;
- buy/sell pressure;
- short-term price momentum;
- separated score buckets for momentum, liquidity, holders/risk, and manipulation;
- risk filters for wash trading, rug ratio, bundlers, and insiders;
- Telegram alerts;
- Telegram analysis commands: `/status`, `/analyze`, `/track`, `/missed`, `/label`, `/review`, and `/help`;
- local JSON analytics for tracked tokens and false negatives.

## Current scope

| In scope | Out of scope |
|---|---|
| Monitoring GMGN trending tokens | Automated buy/sell execution |
| Pump.fun/default Solana filtering, Robinhood Pons filtering, and configurable chain profiles | Wallet custody or key management |
| Telegram alerts | PnL tracking |
| Manual smoke tests | Backtesting |
| Manual analysis and tracking commands | Multi-user access control beyond one chat ID |
| Local JSON learning data | Persistent database infrastructure |

## Trader workflow

1. Configure `.env` with GMGN and Telegram credentials.
2. Start the monitor.
3. Receive Telegram alerts when a token crosses the fast-growth model.
4. Open the GMGN token link.
5. Use `/analyze <token-address>` or `/track <token-address>` to capture extra context.
6. Manually inspect chart, holders, liquidity, socials, and risk.
7. Decide whether to trade outside this bot.

## Top holders enrichment and wallet confidence

GMGN can return top holder wallets for a token. The current MVP behavior is:

1. Run normal fast-growth filtering first.
2. Only when a token is about to alert, request the top holders list.
3. Record the holder snapshot in local analytics.
4. Enrich the Telegram alert with compact wallet confidence.
5. When the token is later labeled with `/label`, use that result to update wallet reputation.
6. Show top good/risky wallets in `/review`.
7. If holders fail or rate-limit, still send the alert without blocking the trader.

The enrichment should prioritize decisions, not raw data dumps:

| Signal | Why the trader cares |
|---|---|
| Top holder concentration | High concentration can mean easier dumps. |
| Pool/exchange addresses | Pool addresses should not be treated like normal whale wallets. |
| New, suspicious, transfer-in wallets | These can reveal manipulated distribution. |
| Smart money / KOL / sniper / bundler / dev tags | Tags help separate real conviction from dangerous clustered activity. |
| Profit and unrealized PnL | Large profitable holders may create sell pressure. |
| Known good / bad wallets | Repeated appearances in labeled tokens create local confidence or risk. |

## Product risks

| Risk | Why it matters | Current mitigation |
|---|---|---|
| False positives | Memecoins spike often and many moves fade quickly. | Score threshold, cooldown, and multiple signal checks. |
| API field drift | GMGN fields may change or be missing. | Defensive parsing and optional-field handling. |
| Holder enrichment latency | Fetching top holders right before an alert can slow delivery. | Best-effort and only for about-to-alert tokens. |
| Holder route rate limits | The top holders route is heavier than token info/security. | Called after local scoring, not across all trending tokens. |
| Restart blindness | In-memory snapshots reset on restart. | None yet; persistence is a recommended next step. |
| Slow reaction time | Market polling can be slower than Telegram commands. | Separate command and market polling intervals. |
| Overconfidence | Alerts are not trade recommendations. | Bot only alerts; it does not execute trades. |

## Next product improvements

1. Tune wallet scoring with real alert outcomes and missed opportunities.
2. Add configurable alert tiers: watch, strong, and urgent.
3. Add deduped token history so alerts show what changed since the previous alert.
4. Add a daily digest of best alerts and ignored tokens.
5. Add a manual `/watch <address>` command for high-conviction tokens.
6. Add backtesting against historical snapshots before tightening thresholds.
