import { asc, eq } from "drizzle-orm";
import { schema, type DB } from "../db/client";
import type { ChatMessage } from "../llm/types";
import { formatUsd } from "../lib/money";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more chars]` : s);
const pretty = (v: unknown) => {
  if (typeof v === "string") {
    try { return JSON.stringify(JSON.parse(v), null, 2); } catch { return v; }
  }
  return JSON.stringify(v, null, 2);
};

/** A full run as a readable markdown transcript. */
export async function renderTranscript(db: DB, runId: string, opts: { full?: boolean } = {}): Promise<string> {
  const max = opts.full ? Infinity : 1500;
  const [run] = await db.select().from(schema.runs).where(eq(schema.runs.id, runId));
  if (!run) throw new Error(`Unknown run ${runId}`);
  const [msgs, calls, tools] = await Promise.all([
    db.select().from(schema.messages).where(eq(schema.messages.runId, runId)).orderBy(asc(schema.messages.id)),
    db.select().from(schema.modelCalls).where(eq(schema.modelCalls.runId, runId)).orderBy(asc(schema.modelCalls.id)),
    db.select().from(schema.toolCalls).where(eq(schema.toolCalls.runId, runId)).orderBy(asc(schema.toolCalls.id)),
  ]);
  const toolById = new Map(tools.map((t) => [t.toolCallId, t]));
  const okCalls = calls.filter((c) => !c.error);

  const out: string[] = [];
  const dur = run.endedAt ? `${((run.endedAt.getTime() - run.startedAt.getTime()) / 1000).toFixed(1)}s` : "running";
  out.push(
    `# Run ${run.id}`,
    "",
    `| | |\n|---|---|\n| Agent | ${run.agentId} |\n| Model | ${run.model} |\n| Trigger | ${run.triggerType} |\n| Started | ${run.startedAt.toISOString()} |\n| Duration | ${dur} |\n| Status | ${run.status}${run.stopReason ? ` (${run.stopReason})` : ""} |\n| Steps | ${run.steps} |\n| Tokens | ${run.promptTokens} in / ${run.completionTokens} out |\n| Cost | ${formatUsd(run.costMicros, 5)} |\n| Dry run | ${run.dryRun ? "yes" : "no"} |`,
  );
  if (run.summary) out.push("", `**Summary:** ${run.summary}`);

  let step = 0;
  for (const row of msgs) {
    const m = row.message as ChatMessage;
    if (m.role === "user") {
      out.push("", "## Trigger", "", clip(String(m.content), opts.full ? Infinity : 4000));
    } else if (m.role === "assistant") {
      const c = okCalls[step++];
      const stats = c
        ? ` · ${c.promptTokens} in (${c.cachedTokens} cached) / ${c.completionTokens} out · ${formatUsd(c.costMicros, 5)} · ${c.latencyMs}ms`
        : "";
      out.push("", `## Step ${step}${stats}`);
      if (typeof m.content === "string" && m.content.trim()) out.push("", m.content.trim().split("\n").map((l) => `> ${l}`).join("\n"));
      for (const tc of m.tool_calls ?? []) {
        if (tc.type !== "function") continue;
        const t = toolById.get(tc.id);
        const mark = t ? (t.isError ? "✗" : "✓") : "?";
        out.push("", `### ${mark} \`${tc.function.name}\`${t ? ` · ${t.durationMs}ms` : ""}`, "", "```json", clip(pretty(t?.input ?? tc.function.arguments), max), "```");
        if (t) out.push("", "Result:", "", "```json", clip(pretty(t.output), max), "```");
      }
    }
  }
  const failed = calls.filter((c) => c.error);
  for (const c of failed) out.push("", `## Step ${c.step}: model call failed`, "", "```", c.error ?? "", "```");
  if (run.error) out.push("", "## Error", "", "```", run.error, "```");
  return out.join("\n") + "\n";
}
