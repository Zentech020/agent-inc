import Link from "next/link";
import { connection } from "next/server";
import { arena } from "@/config";
import { getDb } from "@/runtime";
import { getAdminOverview } from "@/web/admin";
import { requireAdmin } from "@/web/session";
import { dateTime, seriesColor, usd } from "../../_components/format";
import { runNowAction, setAgentKillAction, setBudgetsAction, setGlobalKillAction } from "../actions";
import { Notice } from "./Notice";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function AdminOverview({ searchParams }: Props) {
  await connection();
  await requireAdmin();
  const o = await getAdminOverview(await getDb());
  const dryRun = process.env.DRY_RUN !== "false";

  return (
    <main>
      <Notice searchParams={searchParams} />
      <section className={`killbar ${o.globalKill ? "on" : ""}`}>
        <div>
          <h1>Overview</h1>
          <p className="muted">
            {dryRun ? "Dry run: external side effects are mocked." : "LIVE: real money and real emails."}{" "}
            Global kill switch is <strong>{o.globalKill ? "ON" : "off"}</strong>.
          </p>
        </div>
        <form action={setGlobalKillAction}>
          <input type="hidden" name="on" value={String(!o.globalKill)} />
          <button type="submit" className={o.globalKill ? "" : "danger"}>
            {o.globalKill ? "Turn global kill off" : "Stop all agents"}
          </button>
        </form>
      </section>

      <div className="admin-agents">
        {o.agents.map((a) => (
          <section key={a.id} className="admin-card" style={{ ["--agent" as string]: seriesColor(a.slot) }}>
            <header className="admin-card-head">
              <span className="swatch" aria-hidden />
              <h2>{a.displayName}</h2>
              <span className={`pill pill-${a.killed ? "paused" : a.running ? "running" : "idle"}`}>
                <span className="pill-dot" aria-hidden />{a.killed ? "Paused" : a.running ? "Running" : "Idle"}
              </span>
            </header>
            <p className="muted small"><code>{a.model}</code> · nightly at <code>{a.wakeSchedule}</code> ({arena.timezone})</p>
            {(a.hasPendingApproval || a.hasPendingPost) && (
              <p className="small">
                {a.hasPendingApproval && <Link href="/admin/approvals">Approval waiting</Link>}
                {a.hasPendingApproval && a.hasPendingPost && " · "}
                {a.hasPendingPost && <Link href="/admin/posts">Post draft waiting</Link>}
              </p>
            )}

            <form action={runNowAction} className="row">
              <input type="hidden" name="agentId" value={a.id} />
              <input name="note" placeholder="Note for the run (optional)" maxLength={500} className="grow" />
              <button type="submit">Run now</button>
            </form>
            <form action={setAgentKillAction} className="row spaced">
              <input type="hidden" name="agentId" value={a.id} />
              <input type="hidden" name="on" value={String(!a.killed)} />
              <button type="submit" className={a.killed ? "" : "danger"}>{a.killed ? "Resume agent" : "Pause agent"}</button>
            </form>

            <h3>Weekly budgets</h3>
            <p className="small">
              Model + tools: {usd(a.budgets.tokenUsedUsd)} used of {usd(a.budgets.tokenUsd)}
              {a.budgets.tokenOverridden && <span className="muted"> (config: {usd(a.budgets.configTokenUsd)})</span>}
              <br />
              Spending: {usd(a.budgets.spendUsedUsd)} used{a.budgets.spendPendingUsd > 0 && `, ${usd(a.budgets.spendPendingUsd)} pending`} of {usd(a.budgets.spendUsd)}
              {a.budgets.spendOverridden && <span className="muted"> (config: {usd(a.budgets.configSpendUsd)})</span>}
            </p>
            <form action={setBudgetsAction} className="row">
              <input type="hidden" name="agentId" value={a.id} />
              <label>Model $<input type="number" name="tokenUsd" min={0} max={1000} step={0.5} defaultValue={a.budgets.tokenUsd} required /></label>
              <label>Spend $<input type="number" name="spendUsd" min={0} max={1000} step={0.5} defaultValue={a.budgets.spendUsd} required /></label>
              <button type="submit">Save</button>
              {(a.budgets.tokenOverridden || a.budgets.spendOverridden) && (
                <button type="submit" name="reset" value="true" className="link" formNoValidate>Reset to config</button>
              )}
            </form>

            <h3>Recent runs</h3>
            {a.recentRuns.length === 0 ? <p className="muted small">No runs yet.</p> : (
              <table className="compact">
                <tbody>
                  {a.recentRuns.map((r) => (
                    <tr key={r.id}>
                      <td><Link href={`/admin/runs/${r.id}`}>{dateTime(r.startedAt, arena.timezone)}</Link></td>
                      <td>{r.trigger}</td>
                      <td className={`status-${r.status}`}>{r.status}</td>
                      <td className="num">{r.steps} steps</td>
                      <td className="num">{usd(r.costUsd, { digits: 3 })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        ))}
      </div>
    </main>
  );
}
