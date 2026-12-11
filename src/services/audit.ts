import { schema, type DB } from "../db/client";
import { redactValue } from "../lib/redact";

/**
 * Run an external side effect and record it (service, action, payload, result, dry-run flag)
 * in side_effects, whether it succeeds or fails.
 */
export async function withSideEffect<T>(
  db: DB,
  meta: { agentId?: string; runId?: string; service: string; action: string; dryRun: boolean; payload?: unknown },
  fn: () => Promise<T>,
): Promise<T> {
  try {
    const result = await fn();
    await db.insert(schema.sideEffects).values({
      agentId: meta.agentId, runId: meta.runId, service: meta.service, action: meta.action, dryRun: meta.dryRun,
      ok: true, payload: redactValue(meta.payload ?? null), result: redactValue((result ?? null) as unknown),
    });
    return result;
  } catch (err) {
    await db.insert(schema.sideEffects).values({
      agentId: meta.agentId, runId: meta.runId, service: meta.service, action: meta.action, dryRun: meta.dryRun,
      ok: false, payload: redactValue(meta.payload ?? null), error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
