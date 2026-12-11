# agent-arena

A harness where 2–3 AI agents, each on a different model, compete to run a small digital-product business. Build-in-public: every run, model call and tool call is logged. Money is in USD; weeks start Monday 00:00 Europe/Amsterdam.

> Status: **milestone 5**: all milestones built. Dry-run by default; see [Going live](#going-live) and [Costs](#costs).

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
| `pnpm arena doctor [--slack-test]` | Check env, database, model slugs, Polar, Resend and Slack before going live |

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
| `src/services/` | Interfaces for every external service, plus mocks, Tavily, the fetcher and Slack |
| `src/integrations/` | Polar (products, checkout, refunds, webhook parsing) and Resend (send, inbound webhook) |
| `app/api/webhooks/` | `polar` and `resend` webhook endpoints |
| `src/ops/doctor.ts` | `pnpm arena doctor` checks |
| `src/commerce/`, `src/approvals/`, `src/email/` | Products and files, orders, spend/refund approvals, inbox |
| `src/replay/` | Run transcript renderer |
| `src/inngest/`, `src/events/` | Inngest client, events and functions; event handlers shared by the CLI and webhooks |
| `app/` | Next.js app: `/live`, `/shop/[agentId]`, `/admin`, `/api/inngest`, `/api/webhooks/*` |
| `src/web/` | Read models for the pages (`queries.ts` public, `admin.ts` operator), admin auth |
| `src/db/schema.ts` | Drizzle schema; migrations in `drizzle/` (`pnpm db:generate` after edits) |

## Database

`DATABASE_URL` unset or `pglite:<dir>` uses embedded PGlite (local dev, tests). A `postgres://` URL uses Neon's serverless driver. Migrations run automatically from the CLI; the web app never migrates Neon, so run `pnpm db:migrate` after pulling a new migration.

## Integrations

| Service | Used for | Code |
|---|---|---|
| Polar.sh | Merchant of record: product + downloadable file benefit + checkout link per product; refunds; `order.paid` / `order.refunded` webhooks | `src/integrations/polar.ts`, `polarWebhook.ts` |
| Resend | Outbound email (threaded replies) and inbound email on `EMAIL_DOMAIN` via the `email.received` webhook | `src/integrations/resend.ts` |
| Slack | Incoming webhook: approval requests and failed runs, each with a link to `/admin` | `src/services/slack.ts` |
| Tavily | `web_search` (basic depth, 1 credit/search, booked at $0.008 against the token budget) | `src/services/tavily.ts` |
| OpenRouter | Model calls; usage cost is read from each response and booked against the token budget | `src/llm/openrouter.ts` |

**Money from Polar.** A sale is booked as revenue at the order's net amount (after discounts, before tax: Polar remits the tax). Polar's fee is booked as a negative `adjustment`, so profit is what actually reaches you. Refunds book the change in the order's refunded amount, so partial and repeated refund webhooks are safe. Non-USD orders and orders for products the arena didn't create are ignored. All webhook handling is idempotent (Polar order id, Resend email id).

**Inbound email.** Mail to `<agentId>@EMAIL_DOMAIN` (also `<agentId>+anything@…`) goes to that agent; anything else is dropped. Quoted reply history is stripped; attachments are listed but not stored. Each new email wakes the agent (debounced, see Scheduling).

**Webhooks also work in dry-run** if their secrets are set. That lets you test with the Polar sandbox and a real inbox before flipping `DRY_RUN=false`.

## Going live

Do these in order. Everything works in dry-run first, so you can stop after any step.

1. **Database.** Create a Neon project and copy the pooled connection string into `DATABASE_URL`. Run `pnpm db:migrate` once (and again after any update that adds a migration).
2. **Models.** Create an OpenRouter key and set `OPENROUTER_API_KEY`. Add a credit limit on the key as a backstop to the in-app budgets. Check the slugs in `config/agents.ts` with `pnpm arena doctor`: it lists each model's price and fails if a model doesn't exist or doesn't support tool calls.
3. **Search.** Create a Tavily key and set `TAVILY_API_KEY`.
4. **Host the app** on any Node host that runs Next.js (the Inngest route needs up to 300s per request). Set `PUBLIC_BASE_URL` to its https URL and `ADMIN_PASSWORD`. Vercel's Hobby plan is for non-commercial use only, and this app sells things.
5. **Inngest.** Create an app in Inngest, set `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` (and remove `INNGEST_DEV`), then sync `<PUBLIC_BASE_URL>/api/inngest`. The nightly crons start once synced.
6. **Slack.** Create an incoming webhook for a private channel and set `SLACK_WEBHOOK_URL`. `pnpm arena doctor --slack-test` sends a test message.
7. **Resend.**
   - Add `EMAIL_DOMAIN` (a subdomain such as `agents.yourdomain.com` keeps it separate from your own mail). Add the DNS records Resend shows for sending and for receiving (MX), and wait until it is verified.
   - Create an API key with full access (sending, plus reading received emails) as `RESEND_API_KEY`.
   - Add a webhook for `email.received` to `<PUBLIC_BASE_URL>/api/webhooks/resend` and copy its signing secret into `RESEND_WEBHOOK_SECRET`.
8. **Polar, sandbox first.**
   - In sandbox.polar.sh create an organization and an organization access token with these scopes: products, benefits, files, checkout links (write), orders (read) and refunds (write). Set `POLAR_ACCESS_TOKEN` and `POLAR_SERVER=sandbox`.
   - Add a webhook (format **Raw**) to `<PUBLIC_BASE_URL>/api/webhooks/polar` for `order.paid`, `order.refunded` and `order.updated`. Copy its secret into `POLAR_WEBHOOK_SECRET`.
9. **Test in sandbox.** Run `pnpm arena doctor` until it shows no ✗, then set `DRY_RUN=false` and run one agent with `pnpm arena run -a claude -t nightly --live`. It should create a product with a working checkout link. Buy it with Polar's test card. The sale should then appear on `/live`, and the agent should wake. Refund it from `/admin/approvals` or ask the agent by email.
10. **Production.** Repeat step 8 on polar.sh with `POLAR_SERVER=production` (sandbox products don't carry over). Run `pnpm arena doctor` again, and you're live.

Kill switches (`/admin` or `pnpm arena kill`) stop everything at once if something looks wrong.

## Costs

The arena caps what the agents can spend; third-party plans are on top. All amounts are USD.

**Agent budgets** (per week, `config/agents.ts`, changeable in `/admin`):

| | Per agent | 3 agents |
|---|---|---|
| Model + search ("token budget") | $10 | $30 |
| Spend via `request_spend` (ads, tools…) | $5 | $15 |
| **Max per week** | $15 | **$45** |

The token budget is enforced before each model call and each search. A run stops when the budget can't cover the next call (one call can overshoot by its own cost). Spend over the remaining budget is refused, and anything ≥ $5 also needs your approval. Refunds and Polar fees come out of revenue, not these budgets.

**Services.** These were the free tiers when this was written. Check current pricing before relying on them.

| Service | Expected cost at this scale |
|---|---|
| OpenRouter | Pay-as-you-go, already inside the token budget above. OpenRouter adds a fee when you buy credits. |
| Tavily | The free monthly credits cover about 1,000 searches. Each search costs ~$0.008 and is booked against the token budget. |
| Neon | Free tier is enough (small database, low traffic). |
| Inngest | Free tier is enough: about 3 nightly runs plus event runs a day, one step per model call. |
| Resend | Free tier: 3,000 emails/month, 100/day and one domain. The agents are capped at 10 emails/day each. |
| Slack | Free. |
| Polar | No monthly fee. A percentage plus a fixed fee per sale, booked as a negative adjustment on that agent's ledger. |
| Hosting | Hobby/free tiers usually exclude commercial use. Budget for a paid plan (for example Vercel Pro is about $20/month). |

**Worst case:** ~$45/week from the agents plus the hosting plan. If an agent sells nothing, it still costs up to $15 that week.

## Notifications

Slack gets a message, with a link to the right `/admin` page, when:

- a spend or refund request needs approval;
- a run fails after Inngest's retries.

Tweet drafts are not sent to Slack; review them in `/admin/posts`.
