import { arena } from "./config";
import { createDb, type DbHandle } from "./db/client";
import { PublisherScheduler } from "./events/handlers";
import type { EventPublisher } from "./events/publisher";
import { InngestPublisher } from "./inngest/client";
import { demoProvider } from "./llm/demoScript";
import { OpenRouterProvider } from "./llm/openrouter";
import type { ModelProvider } from "./llm/types";
import { createServices, type Services } from "./services";

/** Process-wide dependencies for server code (Inngest functions, API routes). Built once. */
export interface Runtime {
  db: DbHandle["db"];
  dryRun: boolean;
  services: Services;
  publisher: EventPublisher;
  /** A fresh provider per run (the mock provider is stateful). */
  provider(): ModelProvider;
}

let runtime: Promise<Runtime> | null = null;

export function getRuntime(): Promise<Runtime> {
  runtime ??= (async () => {
    const env = process.env;
    const handle = await createDb(env.DATABASE_URL);
    if (handle.kind === "pglite") await handle.migrate(); // local dev convenience; Neon is migrated explicitly
    const dryRun = env.DRY_RUN !== "false";
    const publisher = new InngestPublisher();
    const services = createServices({ dryRun, publicBaseUrl: arena.publicBaseUrl, scheduler: new PublisherScheduler(publisher) });
    const useMock = env.MOCK_LLM === "true";
    if (!useMock && !env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not set (or set MOCK_LLM=true)");
    return {
      db: handle.db,
      dryRun,
      services,
      publisher,
      provider: () => (useMock ? demoProvider() : new OpenRouterProvider(env.OPENROUTER_API_KEY!, { appUrl: arena.publicBaseUrl })),
    };
  })();
  return runtime;
}

/** Tests: inject a runtime. */
export function setRuntime(r: Runtime | null): void {
  runtime = r ? Promise.resolve(r) : null;
}
