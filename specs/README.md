# Specs — GMGN Monitor Bot

Technical specs per module, generated on 2026-10-05 from static analysis of the source code. Their goal is to let an agent (or developer) understand and document the project without rereading all the code.

For product context and overall architecture, read the root documents first:

- `README.md` — setup, configuration, Telegram commands, market diagnostics.
- `ARCHITECTURE.md` — runtime flow, components, data sources, alert model.
- `PRODUCT.md` — product goal, scope, risks, roadmap.

## Index

| Spec | Modules | What it documents |
|---|---|---|
| [01-config-bootstrap.md](01-config-bootstrap.md) | `config.ts`, `retry.ts`, `main.ts`, shims | Configuration (all keys and defaults), validation, multi-chain profiles, retry with backoff+jitter |
| [02-gmgn-client.md](02-gmgn-client.md) | `gmgn-client.ts` | Trending sources (CLI vs OpenAPI), defensive normalization of the GMGN API, token info/security/top-holders |
| [03-monitor-y-scoring.md](03-monitor-y-scoring.md) | `monitor.ts`, `fast-growth-alert.ts` | Runtime loops, pipeline of a market poll, 4-bucket scoring model, cooldown, in-memory state |
| [04-telegram.md](04-telegram.md) | `telegram-notifier.ts`, `telegram-command-handler.ts` | Message sending/polling, command registration, chat_id authorization, dispatch of `/status` `/analyze` `/track` `/missed` `/label` `/review` `/help` |
| [05-analytics-learning.md](05-analytics-learning.md) | `token-performance-service.ts`, `token-performance-store.ts` | Local learning: analysis, tracking, false negatives, labels, wallet reputation, persisted JSON schema |
| [06-smoke-tests.md](06-smoke-tests.md) | `smoke-telegram.ts`, `smoke-gmgn-trending.ts` | What the smoke tests verify, how to run them, limitations |
| [07-auto-buy.md](07-auto-buy.md) | `auto-buyer.ts`, `auto-buy-state-store.ts` | Userbot buys on the Trojan bot (teleproto/MTProto), daily limit, `/config auto_buy`, session handling |
| [08-creator-watch.md](08-creator-watch.md) | `creator-watch.ts`, `creator-watch-state-store.ts`, `smoke-creator-watch.ts` | Creator wallet watch: pump.fun creation detection via Solana RPC, baseline behavior, direct alert + auto buy without scoring/mcap range |

## Conventions

- Each spec has frontmatter with `module`, `path` and `updated`.
- Specs cite code as `src/file.ts:line`. Lines may drift after editing the code: they must be re-verified when documenting.
- Documented gotchas are real findings from the analysis, not confirmed bugs. Before "fixing" one, reproduce it.

## Maintenance

- When adding a new module: create its spec following the structure of the existing ones and add it to this table.
- When changing a module's behavior: update its spec in the same change (the spec's `updated` frontmatter field).
- Specs describe the current code; `ARCHITECTURE.md`/`PRODUCT.md` describe the architecture and the product. If a spec contradicts those documents, the code (and the spec) win; open a task to realign the docs.
