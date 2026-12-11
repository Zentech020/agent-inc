"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { setAgentKill, setBudgetOverride, setGlobalKill } from "@/agent/state";
import { agentConfigs } from "@/config";
import { decideAndWake, triggerManualRun } from "@/events/handlers";
import { getDb, getRuntime } from "@/runtime";
import { decidePostDraft } from "@/web/admin";
import { ADMIN_COOKIE, SESSION_TTL_MS, adminPassword, checkPassword, createSession } from "@/web/auth";
import { requireAdmin } from "@/web/session";

const agentId = z.string().refine((id) => agentConfigs.some((a) => a.id === id), "Unknown agent");
const uuid = z.string().uuid();

function back(path: string, notice: string, kind: "ok" | "error" = "ok"): never {
  revalidatePath("/admin", "layout");
  redirect(`${path}?${new URLSearchParams({ notice, kind })}`);
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function login(_prev: { error?: string }, form: FormData): Promise<{ error?: string }> {
  const password = adminPassword();
  if (!password) return { error: "Admin is disabled: set ADMIN_PASSWORD (12+ characters)." };
  if (!(await checkPassword(String(form.get("password") ?? ""), password))) {
    await new Promise((r) => setTimeout(r, 1000));
    return { error: "Wrong password." };
  }
  (await cookies()).set(ADMIN_COOKIE, await createSession(password), {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "strict", path: "/", maxAge: SESSION_TTL_MS / 1000,
  });
  redirect("/admin");
}

export async function logout(): Promise<void> {
  (await cookies()).delete(ADMIN_COOKIE);
  redirect("/admin/login");
}

export async function setGlobalKillAction(form: FormData): Promise<void> {
  await requireAdmin();
  const on = form.get("on") === "true";
  await setGlobalKill(await getDb(), on);
  back("/admin", on ? "Global kill switch ON: all agents stopped." : "Global kill switch off.");
}

export async function setAgentKillAction(form: FormData): Promise<void> {
  await requireAdmin();
  const id = agentId.parse(form.get("agentId"));
  const on = form.get("on") === "true";
  await setAgentKill(await getDb(), id, on);
  back("/admin", on ? `${id} paused.` : `${id} resumed.`);
}

const budgetInput = z.object({
  agentId,
  tokenUsd: z.coerce.number().min(0).max(1000),
  spendUsd: z.coerce.number().min(0).max(1000),
});

export async function setBudgetsAction(form: FormData): Promise<void> {
  await requireAdmin();
  if (form.get("reset") === "true") {
    const id = agentId.parse(form.get("agentId"));
    await setBudgetOverride(await getDb(), id, { tokenUsd: null, spendUsd: null });
    back("/admin", `${id}: budgets reset to config.`);
  }
  const parsed = budgetInput.safeParse(Object.fromEntries(form));
  if (!parsed.success) back("/admin", `Invalid budget: ${z.prettifyError(parsed.error)}`, "error");
  const { agentId: id, tokenUsd, spendUsd } = parsed.data;
  await setBudgetOverride(await getDb(), id, { tokenUsd, spendUsd });
  back("/admin", `${id}: weekly budgets set to $${tokenUsd} tokens / $${spendUsd} spending.`);
}

export async function runNowAction(form: FormData): Promise<void> {
  await requireAdmin();
  const id = agentId.parse(form.get("agentId"));
  const note = String(form.get("note") ?? "").trim().slice(0, 500) || undefined;
  let error: string | null = null;
  try {
    await triggerManualRun((await getRuntime()).publisher, id, note);
  } catch (e) {
    error = errorMessage(e);
  }
  if (error) back("/admin", `Could not queue a run: ${error}`, "error");
  back("/admin", `Run queued for ${id}.`);
}

export async function decideApprovalAction(form: FormData): Promise<void> {
  await requireAdmin();
  const id = uuid.parse(form.get("id"));
  const approve = form.get("approve") === "true";
  const note = String(form.get("note") ?? "").trim().slice(0, 500) || undefined;
  let error: string | null = null;
  let result: Awaited<ReturnType<typeof decideAndWake>> | null = null;
  try {
    const rt = await getRuntime();
    result = await decideAndWake(rt.db, rt.services, rt.publisher, id, { approve, note });
  } catch (e) {
    error = errorMessage(e);
  }
  if (error || !result) back("/admin/approvals", error ?? "Unknown error", "error");
  const status = result.status.replace("_", " ");
  if (result.wakeError) back("/admin/approvals", `Approval ${status}, but the agent could not be woken: ${result.wakeError}`, "error");
  back("/admin/approvals", `Approval ${status}; the agent has been woken with the outcome.`, result.status === "failed" ? "error" : "ok");
}

export async function decidePostAction(form: FormData): Promise<void> {
  await requireAdmin();
  const id = uuid.parse(form.get("id"));
  const approve = form.get("approve") === "true";
  const parts = form.getAll("part").map(String);
  let error: string | null = null;
  try {
    await decidePostDraft(await getDb(), id, { approve, parts: approve ? parts : undefined });
  } catch (e) {
    error = errorMessage(e);
  }
  if (error) back("/admin/posts", error, "error");
  back("/admin/posts", approve ? "Approved. Copy it and post it by hand." : "Draft rejected.");
}
