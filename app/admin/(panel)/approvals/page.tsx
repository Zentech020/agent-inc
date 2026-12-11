import Link from "next/link";
import { connection } from "next/server";
import { arena } from "@/config";
import { getDb } from "@/runtime";
import { listApprovals } from "@/web/admin";
import { requireAdmin } from "@/web/session";
import { dateTime, usd } from "../../../_components/format";
import { decideApprovalAction } from "../../actions";
import { Notice } from "../Notice";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
type View = Awaited<ReturnType<typeof listApprovals>>["pending"][number];

function What({ a }: { a: View }) {
  return a.kind === "spend" ? (
    <>
      <strong>Spend {usd(a.amountUsd)}</strong> on {a.vendor}
      <p>{a.reason}</p>
    </>
  ) : (
    <>
      <strong>Refund {usd(a.amountUsd)}</strong>
      {a.order && <> on order {a.order.providerOrderId} ({usd(a.order.amountUsd)} paid, {usd(a.order.refundedUsd)} refunded so far{a.order.customerEmail ? `, ${a.order.customerEmail}` : ""})</>}
      <p>{a.reason}</p>
    </>
  );
}

export default async function ApprovalsPage({ searchParams }: Props) {
  await connection();
  await requireAdmin();
  const { pending, decided } = await listApprovals(await getDb());
  return (
    <main>
      <Notice searchParams={searchParams} />
      <h1>Approvals</h1>
      <p className="muted">
        Spend from ${arena.policy.autoApproveSpendBelowUsd} up and refunds over ${arena.policy.autoRefundUpToUsd} wait here.
        Approved spend is booked to the agent’s ledger; approved refunds are executed. The agent is woken with the outcome.
      </p>

      <h2>Waiting ({pending.length})</h2>
      {pending.length === 0 && <p className="muted">Nothing to decide.</p>}
      {pending.map((a) => (
        <section key={a.id} className="admin-card">
          <p className="muted small">
            {a.agentId} · {dateTime(a.createdAt, arena.timezone)}
            {a.runId && <> · <Link href={`/admin/runs/${a.runId}`}>run</Link></>}
          </p>
          <What a={a} />
          <form action={decideApprovalAction} className="row">
            <input type="hidden" name="id" value={a.id} />
            <input name="note" placeholder="Note for the agent (optional)" maxLength={500} className="grow" />
            <button type="submit" name="approve" value="true">Approve</button>
            <button type="submit" name="approve" value="false" className="danger">Reject</button>
          </form>
        </section>
      ))}

      <h2>Recent decisions</h2>
      {decided.length === 0 ? <p className="muted">None yet.</p> : (
        <table>
          <thead><tr><th>When</th><th>Agent</th><th>Request</th><th>Status</th><th>Note</th></tr></thead>
          <tbody>
            {decided.map((a) => (
              <tr key={a.id}>
                <td>{dateTime(a.decidedAt ?? a.createdAt, arena.timezone)}</td>
                <td>{a.agentId}</td>
                <td>{a.kind} {usd(a.amountUsd)}{a.vendor ? ` · ${a.vendor}` : ""}</td>
                <td className={`status-${a.status}`}>{a.status.replace("_", " ")}</td>
                <td>{a.decisionNote ?? (a.status === "failed" ? JSON.stringify(a.result) : "")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
