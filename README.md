# agent-arena

A harness where 2–3 AI agents, each on a different model, compete to run a small digital-product business. Build-in-public: every run, model call and tool call is logged. Money is in USD; weeks start Monday 00:00 Europe/Amsterdam.

> Status: **milestone 1**: core loop, tool registry, Postgres schema, memory tools, `get_scorecard`, CLI dry-run. The full setup and cost guide comes in milestone 5.

## Quick start (no keys needed)

```bash
pnpm install
pnpm arena run -a claude -t nightly --mock-llm   # scripted model, embedded PGlite in .data/
pnpm test
```

With a real model: put `OPENROUTER_API_KEY` in `.env` and drop `--mock-llm`. Dry-run (mocked external side effects) is the default; `--live` turns it off.

Other commands: `pnpm arena scorecard -a claude`, `pnpm arena kill [-a claude] [--off]`, `pnpm arena migrate`.

## Layout

| Path | What |
|---|---|
| `config/agents.ts` | Agent roster: id, name, model slug, weekly token/spend budgets (USD), wake cron, run limits |
| `prompts/system.md` | System prompt template (`{{placeholders}}`) |
| `prompts/memory-seed/` | Initial `POLICY.md`, `rules-learned.md`, `notes.md` for each new agent |
| `src/agent/loop.ts` | The run loop: limits, model call, tool execution, logging |
| `src/agent/context.ts` | Context: system + memory, history window, trigger + scorecard |
| `src/tools/` | Provider-neutral tools (zod → JSON Schema → OpenAI format in `registry.ts`) |
| `src/llm/` | `ModelProvider` interface, OpenRouter (OpenAI SDK) and mock implementations, prompt-cache markers |
| `src/ledger/` | Ledger (single source of truth for money), budgets, scorecard |
| `src/db/schema.ts` | Drizzle schema; migrations in `drizzle/` (`pnpm db:generate` after edits) |

## Database

`DATABASE_URL` unset or `pglite:<dir>` uses embedded PGlite (local dev, tests). A `postgres://` URL uses Neon's serverless driver. Migrations run automatically from the CLI.
