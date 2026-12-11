import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import type { AgentConfig } from "../config/schema";
import { schema, type DB } from "../db/client";

export const MEMORY_FILES = ["POLICY.md", "rules-learned.md", "notes.md"] as const;
export type MemoryFileName = (typeof MEMORY_FILES)[number];
export const MEMORY_FILE_MAX_CHARS = 20_000;

export const PROMPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../prompts");

/** Create the agent row and seed its memory files from prompts/memory-seed/ if missing. Idempotent. */
export async function ensureAgent(db: DB, cfg: AgentConfig): Promise<void> {
  await db
    .insert(schema.agents)
    .values({ id: cfg.id, displayName: cfg.displayName })
    .onConflictDoUpdate({ target: schema.agents.id, set: { displayName: cfg.displayName } });

  for (const name of MEMORY_FILES) {
    const seed = await readFile(path.join(PROMPTS_DIR, "memory-seed", name), "utf8").catch(() => "");
    await db.insert(schema.memoryFiles).values({ agentId: cfg.id, name, content: seed }).onConflictDoNothing();
  }
}

export const GLOBAL_KILL_KEY = "global_kill";

export async function killState(db: DB, agentId: string): Promise<{ killed: boolean; reason?: string }> {
  const [g] = await db.select().from(schema.settings).where(eq(schema.settings.key, GLOBAL_KILL_KEY));
  if (g?.value === true) return { killed: true, reason: "global kill switch is on" };
  const [a] = await db.select({ killed: schema.agents.killed }).from(schema.agents).where(eq(schema.agents.id, agentId));
  if (a?.killed) return { killed: true, reason: "agent kill switch is on" };
  return { killed: false };
}

export async function setGlobalKill(db: DB, on: boolean): Promise<void> {
  await db
    .insert(schema.settings)
    .values({ key: GLOBAL_KILL_KEY, value: on })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value: on, updatedAt: new Date() } });
}

export async function setAgentKill(db: DB, agentId: string, on: boolean): Promise<void> {
  await db.update(schema.agents).set({ killed: on }).where(eq(schema.agents.id, agentId));
}

export async function readMemory(db: DB, agentId: string, name: MemoryFileName): Promise<string> {
  const [row] = await db
    .select({ content: schema.memoryFiles.content })
    .from(schema.memoryFiles)
    .where(and(eq(schema.memoryFiles.agentId, agentId), eq(schema.memoryFiles.name, name)));
  return row?.content ?? "";
}

export async function writeMemory(
  db: DB, agentId: string, name: MemoryFileName, content: string, runId?: string,
): Promise<void> {
  const now = new Date();
  await db
    .insert(schema.memoryFiles)
    .values({ agentId, name, content, updatedAt: now })
    .onConflictDoUpdate({
      target: [schema.memoryFiles.agentId, schema.memoryFiles.name],
      set: { content, updatedAt: now },
    });
  await db.insert(schema.memoryRevisions).values({ agentId, name, content, runId });
}
