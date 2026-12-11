import { and, eq } from "drizzle-orm";
import { NonRetriableError, cron } from "inngest";
import { acquireAgentLock, releaseAgentLock, renewAgentLock } from "../agent/lock";
import { finishRun, runStep, startRun, type RunDeps, type RunResult } from "../agent/loop";
import { arena, agentConfigs } from "../config";
import { schema } from "../db/client";
import { getRuntime } from "../runtime";
import { inngest } from "./client";
import { agentWake, businessEvent, reminderScheduled, runFinished } from "./events";

/** How long a woken run waits for a busy agent before re-checking the lock. */
const LOCK_WAIT = "5m";
/** Give up queueing after this many waits (~4 hours). */
const MAX_LOCK_WAITS = 48;

async function deps(): Promise<RunDeps> {
  const rt = await getRuntime();
  return { db: rt.db, provider: rt.provider(), dryRun: rt.dryRun, services: rt.services };
}

/**
 * One agent run, as durable steps: acquire the agent's lock (queueing behind a running run),
 * start, one step per model call + tool batch, finish, release.
 *
 * Inngest's concurrency key limits concurrently *executing steps* per agent; the lock is what
 * guarantees one *run* per agent, since steps of two runs could otherwise interleave.
 */
export const agentRun = inngest.createFunction(
  {
    id: "agent-run",
    triggers: [agentWake],
    concurrency: [{ key: "event.data.agentId", limit: 1 }, { limit: 3 }],
    retries: 2,
    onFailure: async ({ event, error, step }) => {
      const agentId = (event.data.event.data as { agentId: string }).agentId;
      const owner = `inngest:${event.data.run_id}`;
      const runId = await step.run("mark-failed", async () => {
        const rt = await getRuntime();
        const [lock] = await rt.db.select().from(schema.agentLocks).where(eq(schema.agentLocks.agentId, agentId));
        if (lock?.owner !== owner) return null; // never got the lock, so it never started a run
        const [running] = await rt.db
          .select({ id: schema.runs.id })
          .from(schema.runs)
          .where(and(eq(schema.runs.agentId, agentId), eq(schema.runs.status, "running")));
        if (running) await finishRun(running.id, { status: "failed", stopReason: "error", error: error.message }, { db: rt.db });
        await releaseAgentLock(rt.db, agentId, owner);
        return running?.id ?? null;
      });
      await step.run("notify", async () => {
        const rt = await getRuntime();
        const where = runId ? `${rt.services.publicBaseUrl}/admin/runs/${runId}` : `${rt.services.publicBaseUrl}/admin`;
        await rt.services.notifier.notify({ text: `Run failed for ${agentId}: ${error.message.slice(0, 300)}`, url: where }).catch(() => undefined);
      });
      await step.sendEvent("run-finished", runFinished.create({ agentId, runId, status: "failed" }));
    },
  },
  async ({ event, step, runId: inngestRunId }) => {
    const { agentId, trigger } = event.data;
    // Memoized, so every re-entry of this run sees the same owner (onFailure derives it from run_id too).
    const owner = await step.run("lock-owner", () => `inngest:${inngestRunId}`);

    for (let attempt = 0; ; attempt++) {
      const got = await step.run(`acquire-lock-${attempt}`, async () => acquireAgentLock((await getRuntime()).db, agentId, owner));
      if (got) break;
      if (attempt >= MAX_LOCK_WAITS) throw new NonRetriableError(`Agent ${agentId} stayed busy; giving up on this wake-up`);
      await step.waitForEvent(`wait-for-agent-${attempt}`, { event: runFinished, timeout: LOCK_WAIT, match: "data.agentId" });
    }

    const start = await step.run("start", async () => startRun(agentId, trigger, await deps()));
    let result: RunResult;
    if (start.skipped) {
      result = start.skipped;
    } else {
      const maxSteps = agentConfigs.find((a) => a.id === agentId)?.limits.maxSteps ?? 40;
      let outcome = null;
      // runStep enforces max_steps itself; the +2 is only a backstop against an endless loop.
      for (let i = 1; i <= maxSteps + 2 && !outcome; i++) {
        const out = await step.run(`step-${i}`, async () => {
          const d = await deps();
          if (!(await renewAgentLock(d.db, agentId, owner))) throw new NonRetriableError("Lost the agent lock");
          return runStep(start.runId, d);
        });
        if (out.done) outcome = out;
      }
      result = await step.run("finish", async () =>
        finishRun(start.runId, outcome ?? { status: "stopped", stopReason: "max_steps" }, await deps()),
      );
    }

    await step.run("release-lock", async () => releaseAgentLock((await getRuntime()).db, agentId, owner));
    await step.sendEvent("run-finished", runFinished.create({ agentId, runId: result.runId, status: result.status }));
    return result;
  },
);

/** Nightly CEO run per agent, on its own schedule (in the arena timezone). */
export const nightlyRuns = agentConfigs.map((a) =>
  inngest.createFunction(
    { id: `nightly-${a.id}`, triggers: [cron(`TZ=${arena.timezone} ${a.wakeSchedule}`)] },
    async ({ step }) => {
      await step.sendEvent("wake", agentWake.create({ agentId: a.id, trigger: { type: "nightly" } }));
    },
  ),
);

/** Sleep until a reminder is due, then wake the agent (unless it was cancelled or already fired). */
export const reminderWake = inngest.createFunction(
  { id: "reminder-wake", triggers: [reminderScheduled] },
  async ({ event, step }) => {
    await step.sleepUntil("wait-until-due", new Date(event.data.dueAt));
    const reminder = await step.run("claim", async () => {
      const rt = await getRuntime();
      const [r] = await rt.db
        .update(schema.reminders)
        .set({ status: "fired" })
        .where(and(eq(schema.reminders.id, event.data.reminderId), eq(schema.reminders.status, "pending")))
        .returning();
      return r ? { id: r.id, note: r.note, setAt: r.createdAt.toISOString() } : null;
    });
    if (!reminder) return { skipped: true };
    await step.sendEvent("wake", agentWake.create({
      agentId: event.data.agentId,
      trigger: { type: "reminder", payload: { reminderId: reminder.id, note: reminder.note, setAt: reminder.setAt } },
    }));
    return { woke: true };
  },
);

/**
 * Emails, sales and refunds: debounced per agent and kind, so a burst becomes one run,
 * and rate limited per agent per day. Anything past the cap waits for the nightly run
 * (the agent sees it in its inbox and scorecard).
 */
export const businessEventWake = inngest.createFunction(
  {
    id: "business-event-wake",
    triggers: [businessEvent],
    debounce: {
      key: 'event.data.agentId + "-" + event.data.kind',
      period: `${arena.policy.eventWakeDebounceMinutes}m`,
      timeout: "30m",
    },
    rateLimit: { key: "event.data.agentId", limit: arena.policy.maxEventRunsPerDay, period: "24h" },
  },
  async ({ event, step }) => {
    const { agentId, kind, payload } = event.data;
    const note = {
      email: "You have new email. There may be more than one; check your inbox.",
      sale: "You made a sale. There may be more than one; see recentOrders in your scorecard.",
      refund: "A refund was processed. There may be more than one; see your scorecard.",
    }[kind];
    await step.sendEvent("wake", agentWake.create({ agentId, trigger: { type: kind, payload: { latest: payload, note } } }));
  },
);

export const functions = [agentRun, reminderWake, businessEventWake, ...nightlyRuns];
