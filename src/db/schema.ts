import {
  bigint, bigserial, boolean, customType, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => "bytea" });

/** Money is stored as integer micro-dollars (1 USD = 1_000_000). */
const micros = (name: string) => bigint(name, { mode: "number" });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

/** Runtime state per agent. Static config (model, budgets) lives in config/agents.ts. */
export const agents = pgTable("agents", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  killed: boolean("killed").notNull().default(false),
  /** Weekly budgets set in /admin; null = use config/agents.ts. */
  tokenBudgetMicros: micros("token_budget_micros"),
  spendBudgetMicros: micros("spend_budget_micros"),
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
    /** System message + history window, frozen at run start so every step sends the same cacheable prefix. */
    prefix: jsonb("prefix"),
    /** Set by end_run: the run finishes after the current tool batch. */
    endRequested: boolean("end_requested").notNull().default(false),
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

/** token_cost = model usage; tool_cost = metered tool usage (e.g. search). Both count against the weekly token budget. */
export type LedgerType = "sale" | "refund" | "spend" | "token_cost" | "tool_cost" | "adjustment";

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

export type ProductStatus = "active" | "archived";

export const products = pgTable(
  "products",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    name: text("name").notNull(),
    description: text("description").notNull(),
    priceMicros: micros("price_micros").notNull(),
    status: text("status").$type<ProductStatus>().notNull().default("active"),
    fileId: uuid("file_id"),
    /** Commerce-provider references (Lemon Squeezy ids, or mock ids in dry-run). */
    provider: text("provider").notNull(),
    providerRef: jsonb("provider_ref").$type<Record<string, string>>().notNull().default({}),
    checkoutUrl: text("checkout_url"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("products_agent_idx").on(t.agentId, t.status)],
);

export const productFiles = pgTable("product_files", {
  id: uuid("id").primaryKey().defaultRandom(),
  agentId: text("agent_id").notNull().references(() => agents.id),
  productId: uuid("product_id"),
  filename: text("filename").notNull(),
  format: text("format").$type<"md" | "pdf" | "zip">().notNull(),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  bytes: bytea("bytes").notNull(),
  /** The markdown the agent wrote (one or more files), kept for the public record. */
  source: jsonb("source").$type<{ name: string; content: string }[]>().notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Structured shop landing content, rendered by the web app at /shop/[agentId]. */
export const shopPages = pgTable("shop_pages", {
  agentId: text("agent_id").primaryKey().references(() => agents.id),
  content: jsonb("content").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const shopPageRevisions = pgTable("shop_page_revisions", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  agentId: text("agent_id").notNull(),
  content: jsonb("content").notNull(),
  runId: uuid("run_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const orders = pgTable(
  "orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    provider: text("provider").notNull(),
    providerOrderId: text("provider_order_id").notNull(),
    productId: uuid("product_id"),
    customerEmail: text("customer_email"),
    amountMicros: micros("amount_micros").notNull(),
    refundedMicros: micros("refunded_micros").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("orders_provider_order_uq").on(t.provider, t.providerOrderId), index("orders_agent_idx").on(t.agentId)],
);

export type ApprovalKind = "spend" | "refund";
export type ApprovalStatus = "pending" | "auto_approved" | "approved" | "rejected" | "failed";

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    runId: uuid("run_id"),
    kind: text("kind").$type<ApprovalKind>().notNull(),
    amountMicros: micros("amount_micros").notNull(),
    /** spend: { vendor, reason }; refund: { orderId, reason } */
    details: jsonb("details").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<ApprovalStatus>().notNull(),
    decisionNote: text("decision_note"),
    result: jsonb("result"),
    createdAt: ts("created_at").notNull().defaultNow(),
    decidedAt: ts("decided_at"),
  },
  (t) => [index("approvals_status_idx").on(t.status, t.createdAt), index("approvals_agent_idx").on(t.agentId)],
);

export type EmailStatus = "received" | "sent" | "mocked" | "failed";

export const emails = pgTable(
  "emails",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    direction: text("direction").$type<"in" | "out">().notNull(),
    fromAddr: text("from_addr").notNull(),
    toAddr: text("to_addr").notNull(),
    subject: text("subject").notNull(),
    text: text("text").notNull(),
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    /** Email provider's id (Resend), unique per direction: inbound webhook retries are ignored. */
    providerId: text("provider_id"),
    status: text("status").$type<EmailStatus>().notNull(),
    readAt: ts("read_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("emails_agent_idx").on(t.agentId, t.createdAt), uniqueIndex("emails_direction_provider_uq").on(t.direction, t.providerId)],
);

export const postDrafts = pgTable(
  "post_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    agentId: text("agent_id").notNull().references(() => agents.id),
    runId: uuid("run_id"),
    /** One element = single tweet; several = thread. */
    parts: jsonb("parts").$type<string[]>().notNull(),
    note: text("note"),
    status: text("status").$type<"pending" | "approved" | "rejected">().notNull().default("pending"),
    editedParts: jsonb("edited_parts").$type<string[]>(),
    createdAt: ts("created_at").notNull().defaultNow(),
    decidedAt: ts("decided_at"),
  },
  (t) => [index("post_drafts_status_idx").on(t.status, t.createdAt)],
);

/** Every external side effect (real or mocked in dry-run), for audit and the public record. */
export const sideEffects = pgTable(
  "side_effects",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id"),
    runId: uuid("run_id"),
    service: text("service").notNull(),
    action: text("action").notNull(),
    dryRun: boolean("dry_run").notNull(),
    ok: boolean("ok").notNull(),
    payload: jsonb("payload"),
    result: jsonb("result"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("side_effects_agent_idx").on(t.agentId, t.createdAt)],
);

/** One active run per agent. A lease: expires if its holder dies, renewed on every step. */
export const agentLocks = pgTable("agent_locks", {
  agentId: text("agent_id").primaryKey(),
  owner: text("owner").notNull(),
  expiresAt: ts("expires_at").notNull(),
});
