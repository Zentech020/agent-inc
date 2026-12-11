import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

export type DB = PgDatabase<PgQueryResultHKT, typeof schema>;
export { schema };

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");

export interface DbHandle {
  db: DB;
  kind: "pglite" | "neon";
  migrate(): Promise<void>;
  close(): Promise<void>;
}

/**
 * DATABASE_URL:
 *   unset / "pglite:<dir>"  embedded PGlite on disk (default .data/pglite)
 *   "pglite:memory"         in-memory PGlite (tests)
 *   "postgres://..."        Neon (serverless driver over websockets)
 */
export async function createDb(url = process.env.DATABASE_URL ?? "pglite:.data/pglite"): Promise<DbHandle> {
  if (url.startsWith("pglite:")) {
    const target = url.slice("pglite:".length);
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    if (target !== "memory") mkdirSync(target, { recursive: true });
    const client = target === "memory" ? new PGlite() : new PGlite(target);
    const db = drizzle(client, { schema });
    return {
      db: db as unknown as DB,
      kind: "pglite",
      migrate: () => migrate(db, { migrationsFolder: MIGRATIONS }),
      close: () => client.close(),
    };
  }
  const { Pool, neonConfig } = await import("@neondatabase/serverless");
  const { drizzle } = await import("drizzle-orm/neon-serverless");
  const { migrate } = await import("drizzle-orm/neon-serverless/migrator");
  const ws = (await import("ws")).default;
  neonConfig.webSocketConstructor = ws;
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
  return {
    db: db as unknown as DB,
    kind: "neon",
    migrate: () => migrate(db, { migrationsFolder: MIGRATIONS }),
    close: () => pool.end(),
  };
}
