import { and, eq, lt, or } from "drizzle-orm";
import { schema, type DB } from "../db/client";

export const LOCK_TTL_MS = 15 * 60_000;

/**
 * Acquire (or re-acquire) the agent's run lock. Succeeds if it's free, expired, or already ours.
 * Atomic: a single upsert guarded by the WHERE clause.
 */
export async function acquireAgentLock(db: DB, agentId: string, owner: string, now = new Date()): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + LOCK_TTL_MS);
  const rows = await db
    .insert(schema.agentLocks)
    .values({ agentId, owner, expiresAt })
    .onConflictDoUpdate({
      target: schema.agentLocks.agentId,
      set: { owner, expiresAt },
      setWhere: or(eq(schema.agentLocks.owner, owner), lt(schema.agentLocks.expiresAt, now)),
    })
    .returning({ owner: schema.agentLocks.owner });
  return rows.length > 0 && rows[0]!.owner === owner;
}

/** Extend our lease; false if we lost it. */
export async function renewAgentLock(db: DB, agentId: string, owner: string, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(schema.agentLocks)
    .set({ expiresAt: new Date(now.getTime() + LOCK_TTL_MS) })
    .where(and(eq(schema.agentLocks.agentId, agentId), eq(schema.agentLocks.owner, owner)))
    .returning({ owner: schema.agentLocks.owner });
  return rows.length > 0;
}

export async function releaseAgentLock(db: DB, agentId: string, owner: string): Promise<void> {
  await db.delete(schema.agentLocks).where(and(eq(schema.agentLocks.agentId, agentId), eq(schema.agentLocks.owner, owner)));
}

export async function lockHolder(db: DB, agentId: string): Promise<{ owner: string; expiresAt: Date } | null> {
  const [r] = await db.select().from(schema.agentLocks).where(eq(schema.agentLocks.agentId, agentId));
  return r ?? null;
}

