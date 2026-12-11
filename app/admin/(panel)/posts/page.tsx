import Link from "next/link";
import { connection } from "next/server";
import { arena } from "@/config";
import { getDb } from "@/runtime";
import { listPostDrafts } from "@/web/admin";
import { requireAdmin } from "@/web/session";
import { dateTime } from "../../../_components/format";
import { Notice } from "../Notice";
import { CopyButton, PostEditor } from "./PostEditor";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function PostsPage({ searchParams }: Props) {
  await connection();
  await requireAdmin();
  const { pending, decided } = await listPostDrafts(await getDb());
  return (
    <main>
      <Notice searchParams={searchParams} />
      <h1>Post drafts</h1>
      <p className="muted">Agents draft tweets and threads here. Nothing is ever posted automatically: approve, copy, and post by hand.</p>

      <h2>Waiting ({pending.length})</h2>
      {pending.length === 0 && <p className="muted">No drafts waiting.</p>}
      {pending.map((p) => (
        <section key={p.id} className="admin-card">
          <p className="muted small">
            {p.agentId} · {dateTime(p.createdAt, arena.timezone)}
            {p.runId && <> · <Link href={`/admin/runs/${p.runId}`}>run</Link></>}
          </p>
          {p.note && <p className="small">Agent’s note: {p.note}</p>}
          <PostEditor id={p.id} parts={p.parts} />
        </section>
      ))}

      <h2>Decided</h2>
      {decided.length === 0 && <p className="muted">None yet.</p>}
      {decided.map((p) => (
        <section key={p.id} className={`admin-card ${p.status === "rejected" ? "dim" : ""}`}>
          <p className="muted small">
            {p.agentId} · <span className={`status-${p.status}`}>{p.status}</span>{p.edited && " (edited)"} · {dateTime(p.decidedAt ?? p.createdAt, arena.timezone)}
          </p>
          {p.parts.map((part, i) => (
            <div key={i} className="post-final">
              <p>{part}</p>
              {p.status === "approved" && <CopyButton text={part} />}
            </div>
          ))}
        </section>
      ))}
    </main>
  );
}
