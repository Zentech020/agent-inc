import Link from "next/link";
import { connection } from "next/server";
import { agentConfigs, arena } from "@/config";
import { getDb } from "@/runtime";
import { listRuns } from "@/web/admin";
import { requireAdmin } from "@/web/session";
import { dateTime, usd } from "../../../_components/format";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function RunsPage({ searchParams }: Props) {
  await connection();
  await requireAdmin();
  const sp = await searchParams;
  const agentId = typeof sp.agent === "string" && agentConfigs.some((a) => a.id === sp.agent) ? sp.agent : undefined;
  const beforeRaw = typeof sp.before === "string" ? new Date(sp.before) : undefined;
  const before = beforeRaw && !Number.isNaN(beforeRaw.getTime()) ? beforeRaw : undefined;
  const { runs, more } = await listRuns(await getDb(), { agentId, before });
  const q = (extra: Record<string, string>) => `?${new URLSearchParams({ ...(agentId ? { agent: agentId } : {}), ...extra })}`;

  return (
    <main>
      <h1>Runs</h1>
      <p className="row">
        <Link href="/admin/runs" className={!agentId ? "active" : ""}>All</Link>
        {agentConfigs.map((a) => (
          <Link key={a.id} href={`/admin/runs?agent=${a.id}`} className={agentId === a.id ? "active" : ""}>{a.displayName}</Link>
        ))}
      </p>
      {runs.length === 0 ? <p className="muted">No runs.</p> : (
        <table>
          <thead>
            <tr><th>Started</th><th>Agent</th><th>Trigger</th><th>Status</th><th className="num">Steps</th><th className="num">Cost</th><th>Summary</th></tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td><Link href={`/admin/runs/${r.id}`}>{dateTime(r.startedAt, arena.timezone)}</Link></td>
                <td>{r.agentId}</td>
                <td>{r.trigger}{r.dryRun && <span className="muted"> · dry</span>}</td>
                <td className={`status-${r.status}`} title={r.stopReason ?? undefined}>{r.status}</td>
                <td className="num">{r.steps}</td>
                <td className="num">{usd(r.costUsd, { digits: 3 })}</td>
                <td className="clip">{r.summary ?? r.stopReason ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {more && runs.length > 0 && <p><Link href={`/admin/runs${q({ before: runs[runs.length - 1]!.startedAt })}`}>Older →</Link></p>}
    </main>
  );
}
