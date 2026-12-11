import {
  bigint, bigserial, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";

/** Money is stored as integer micro-dollars (1 USD = 1_000_000). */
const micros = (name: string) => bigint(name, { mode: "number" });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** Runtime state per agent. Static config (model, budgets) lives in config/agents.ts. */
export const agents = pgTable("agents", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  killed: boolean("killed").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Global key/value settings (e.g. global kill switch). */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export type RunStatus = "running" | "completed" | "stopped" | "failed" | "skipped";

export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    triggerType: text("trigger_type").notNull(),
    triggerPayload: jsonb("trigger_payload").notNull().default({}),
    model: text("model").notNull(),
    dryRun: boolean("dry_run").notNull(),
    status: text("status").$type<RunStatus>().notNull(),
    stopReason: text("stop_reason"),
    summary: text("summary"),
    steps: integer("steps").notNull().default(0),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    costMicros: micros("cost_micros").notNull().default(0),
    error: text("error"),
    startedAt: ts("started_at").notNull().defaultNow(),
    endedAt: ts("ended_at"),
  },
  (t) => [index("runs_agent_started_idx").on(t.agentId, t.startedAt)],
);

/** Full conversation history per agent (OpenAI chat message shape in `message`). */
export const messages = pgTable(
  "messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    runId: uuid("run_id").notNull().references(() => runs.id),
    role: text("role").$type<"user" | "assistant" | "tool">().notNull(),
    message: jsonb("message").notNull(),
    tokenEstimate: integer("token_estimate").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("messages_agent_id_idx").on(t.agentId, t.id)],
);

export const modelCalls = pgTable(
  "model_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    runId: uuid("run_id").notNull().references(() => runs.id),
    step: integer("step").notNull(),
    model: text("model").notNull(),
    servedModel: text("served_model"),
    generationId: text("generation_id"),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    costMicros: micros("cost_micros").notNull().default(0),
    latencyMs: integer("latency_ms").notNull(),
    finishReason: text("finish_reason"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("model_calls_run_idx").on(t.runId)],
);

export const toolCalls = pgTable(
  "tool_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    runId: uuid("run_id").notNull().references(() => runs.id),
    step: integer("step").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    name: text("name").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    isError: boolean("is_error").notNull().default(false),
    durationMs: integer("duration_ms").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("tool_calls_run_idx").on(t.runId), index("tool_calls_agent_idx").on(t.agentId, t.createdAt)],
);

export const memoryFiles = pgTable(
  "memory_files",
  {
    agentId: text("agent_id").notNull().references(() => agents.id),
    name: text("name").notNull(),
    content: text("content").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.name] })],
);

/** Every memory change is kept, for the public record. */
export const memoryRevisions = pgTable("memory_revisions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  agentId: text("agent_id").notNull(),
  name: text("name").notNull(),
  content: text("content").notNull(),
  runId: uuid("run_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export type LedgerType = "sale" | "refund" | "spend" | "token_cost" | "adjustment";

/**
 * The single source of truth for money. Amounts are positive; `type` gives the direction
 * (sale = in; refund, spend, token_cost = out; adjustment = signed).
 */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    type: text("type").$type<LedgerType>().notNull(),
    amountMicros: micros("amount_micros").notNull(),
    description: text("description").notNull(),
    /** External/idempotency reference, e.g. Lemon Squeezy order id or model call id. */
    ref: text("ref"),
    runId: uuid("run_id"),
    meta: jsonb("meta"),
    occurredAt: ts("occurred_at").notNull().defaultNow(),
  },
  (t) => [
    index("ledger_agent_time_idx").on(t.agentId, t.occurredAt),
    uniqueIndex("ledger_type_ref_uq").on(t.type, t.ref),
  ],
);

export const reminders = pgTable(
  "reminders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    dueAt: ts("due_at").notNull(),
    note: text("note").notNull(),
    status: text("status").$type<"pending" | "fired" | "cancelled">().notNull().default("pending"),
    runId: uuid("run_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("reminders_agent_status_idx").on(t.agentId, t.status)],
);

/** Public one-liners for the live page. */
export const logNotes = pgTable(
  "log_notes",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    runId: uuid("run_id"),
    text: text("text").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("log_notes_agent_idx").on(t.agentId, t.createdAt)],
);
