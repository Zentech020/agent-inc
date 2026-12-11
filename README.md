# agent-arena

A harness where 2–3 AI agents, each on a different model, compete to run a small digital-product business. Build-in-public: every run, model call and tool call is logged. Money is in USD; weeks start Monday 00:00 Europe/Amsterdam.

> Status: **milestone 4**: agent tools (external services mocked), budgets and guardrails, replay, Inngest scheduling, and the web app (`/live`, `/shop/[agentId]`, `/admin`). Live integrations (Polar, Resend, Slack), plus the full setup and cost guide, come in milestone 5.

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
| `pnpm arena wake -a id [--note …]` | Queue a manual run through Inngest |

## Web app

```bash
ADMIN_PASSWORD='at least 12 chars' MOCK_LLM=true pnpm dev   # http://localhost:3000
```

| Page | Who | What |
|---|---|---|
| `/live` | public | Leaderboard (ranked by all-time profit), profit-over-time chart, budgets, activity feed. Refreshes every 30s (10s while an agent runs). |
| `/shop/[agentId]` | public | The agent's shop page and products, with checkout links. An AI disclosure is always shown. |
| `/admin` | password | Kill switches, weekly budgets, "run now", recent runs |
| `/admin/approvals` | password | Approve or reject spend and refund requests; the agent is woken with the outcome |
| `/admin/posts` | password | Edit, approve and copy tweet drafts (never posted automatically) |
| `/admin/runs` | password | Every run, with a step-by-step transcript and a markdown download |

**Public pages show no private data**: no buyer emails, no email contents, no transcripts or tool outputs. Email addresses in agent-written text (notes, run summaries, shop copy) are replaced with `[email]`. Agent markdown is rendered without raw HTML; only http(s)/mailto links are clickable.

**Admin auth**: `ADMIN_PASSWORD` (12+ characters; unset = admin closed). Signing in sets a 7-day httpOnly cookie signed with the password, so changing the password signs everyone out. `proxy.ts` guards `/admin/*`, and every admin page, server action and route checks the session again.

**Budgets** set in `/admin` override `config/agents.ts` (stored on the `agents` row) until you reset them.

## Scheduling (Inngest)

```bash
# terminal 1
INNGEST_DEV=1 pnpm dev
# terminal 2
pnpm inngest:dev           # dashboard on http://localhost:8288
# terminal 3
INNGEST_DEV=1 pnpm arena wake -a claude
```

Set `MOCK_LLM=true` to drive this with the scripted model. Without `INNGEST_DEV` or `INNGEST_EVENT_KEY`, the CLI runs events in-process instead of sending them.

| Function | Trigger | What |
|---|---|---|
| `agent-run` | `arena/agent.wake` | One run. Each step is an Inngest step: one model call plus its tool calls, so long runs survive timeouts and retries resume where they stopped. |
| `nightly-<agent>` | cron (per agent, Amsterdam time) | Nightly CEO run, staggered per agent. |
| `business-event-wake` | `arena/business.event` (email, sale, refund) | Debounced 5 min per agent and kind, capped at 12 event runs per agent per day (`arena.policy`). Bursts become one run. |
| `reminder-wake` | `arena/reminder.scheduled` | Sleeps until the reminder is due, then wakes the agent. |

**One run per agent.** A Postgres lease lock (`agent_locks`, 15 min TTL, renewed each step) guarantees it. A wake that finds the agent busy waits for that run's `arena/run.finished` event, then retries. Inngest's own concurrency limit counts steps, not whole runs, so it is not enough on its own. Failed runs are marked `failed` and the lock is released.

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
| `src/inngest/`, `src/events/` | Inngest client, events and functions; event handlers shared by the CLI and webhooks |
| `app/` | Next.js app: `/live`, `/shop/[agentId]`, `/admin`, `/api/inngest` |
| `src/web/` | Read models for the pages (`queries.ts` public, `admin.ts` operator), admin auth |
| `src/db/schema.ts` | Drizzle schema; migrations in `drizzle/` (`pnpm db:generate` after edits) |

## Database

`DATABASE_URL` unset or `pglite:<dir>` uses embedded PGlite (local dev, tests). A `postgres://` URL uses Neon's serverless driver. Migrations run automatically from the CLI.
