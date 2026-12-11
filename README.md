# agent-arena

A harness where 2–3 AI agents, each on a different model, compete to run a small digital-product business. Build-in-public: every run, model call and tool call is logged. Money is in USD; weeks start Monday 00:00 Europe/Amsterdam.

> Status: **milestone 2**: all agent tools (external services mocked), budgets and guardrails, replay. Live integrations (Polar, Resend, Slack) and scheduling (Inngest) come in milestones 3 and 5, along with the full setup and cost guide.

## Quick start (no keys needed)

```bash
pnpm install
pnpm arena run -a claude -t nightly --mock-llm   # scripted model, embedded PGlite in .data/
pnpm test
```

With a real model: put `OPENROUTER_API_KEY` in `.env` and drop `--mock-llm`. Dry-run (mocked external side effects) is the default; `--live` turns it off.

Other commands:

| Command | What |
|---|---|
| `pnpm arena runs [-a id]` | List recent runs |
| `pnpm replay <runId> [--full] [--out run.md]` | Print a run as a readable transcript |
| `pnpm arena scorecard -a id` | Scorecard as the agent sees it |
| `pnpm arena approvals` / `pnpm arena approve <id> [--reject] [--note …]` | Pending spend/refund approvals |
| `pnpm arena simulate sale -a id` / `simulate email -a id --from … --subject … --text …` | Fake events for dry-run testing |
| `pnpm arena kill [-a id] [--off]` | Kill switches |

## Tools

memory_read/write/append · get_scorecard · web_search (Tavily) · fetch_url · shop_update_page · product_create/update/archive (files written as markdown, delivered as md, PDF or zip) · email_list/read/send · request_spend · refund · set_reminder · draft_post · log_note · end_run

## Guardrails (in code)

Limits are in `config/agents.ts` (`arena.policy` and per-agent `limits`).

- **Budgets.** Weekly token budget = model cost + metered tools (search). Spend over the remaining weekly budget is refused; pending requests reserve budget. Spend under $5 is auto-approved; refunds up to $10 run automatically; everything else goes to `/admin` and Slack.
- **Kill switches** (global and per agent) stop runs and refuse every tool with external effects.
- **Email** only to people who emailed the agent first; 10/day and 3/recipient/day; AI disclosure footer.
- **Secrets** (env values with KEY/TOKEN/SECRET/… names) are redacted from everything sent to the model and from stored tool output. `fetch_url` refuses private and local addresses.
- **Side effects** (real or mocked) are all recorded in `side_effects`.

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
| `src/services/` | Interfaces for every external service, plus mocks, Tavily and the fetcher |
| `src/commerce/`, `src/approvals/`, `src/email/` | Products and files, orders, spend/refund approvals, inbox |
| `src/replay/` | Run transcript renderer |
| `src/db/schema.ts` | Drizzle schema; migrations in `drizzle/` (`pnpm db:generate` after edits) |

## Database

`DATABASE_URL` unset or `pglite:<dir>` uses embedded PGlite (local dev, tests). A `postgres://` URL uses Neon's serverless driver. Migrations run automatically from the CLI.
