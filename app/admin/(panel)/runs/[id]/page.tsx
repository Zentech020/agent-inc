import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { arena } from "@/config";
import { getDb } from "@/runtime";
import { getRunDetail } from "@/web/admin";
import { requireAdmin } from "@/web/session";
import { dateTime, usd } from "../../../../_components/format";

type Props = { params: Promise<{ id: string }> };

const json = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));

function Block({ value, label }: { value: unknown; label: string }) {
  const text = json(value) ?? "";
  if (text.length <= 1200) return <pre className="code">{text}</pre>;
  return (
    <details>
      <summary>{label} ({text.length.toLocaleString()} chars)</summary>
      <pre className="code">{text}</pre>
    </details>
  );
}

export default async function RunPage({ params }: Props) {
  await connection();
  await requireAdmin();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const d = await getRunDetail(await getDb(), id);
  if (!d) notFound();
  const { run } = d;
  const duration = run.endedAt ? `${((new Date(run.endedAt).getTime() - new Date(run.startedAt).getTime()) / 1000).toFixed(1)}s` : "running";

  return (
    <main className="transcript">
      <p><Link href={`/admin/runs?agent=${run.agentId}`}>← {run.agentId} runs</Link></p>
      <h1>{run.agentId} · {run.trigger} run</h1>
      <dl className="run-meta">
        <div><dt>Started</dt><dd>{dateTime(run.startedAt, arena.timezone)}</dd></div>
        <div><dt>Duration</dt><dd>{duration}</dd></div>
        <div><dt>Status</dt><dd className={`status-${run.status}`}>{run.status}{run.stopReason ? ` (${run.stopReason})` : ""}</dd></div>
        <div><dt>Steps</dt><dd>{run.steps}</dd></div>
        <div><dt>Tokens</dt><dd>{run.promptTokens.toLocaleString()} in / {run.completionTokens.toLocaleString()} out</dd></div>
        <div><dt>Cost</dt><dd>{usd(run.costUsd, { digits: 4 })}</dd></div>
        <div><dt>Model</dt><dd>{run.model}</dd></div>
        <div><dt>Mode</dt><dd>{run.dryRun ? "dry run" : "live"}</dd></div>
      </dl>
      <p className="small"><a href={`/admin/runs/${run.id}/transcript`}>Download full transcript (markdown)</a></p>
      {run.summary && <p className="summary"><strong>Summary:</strong> {run.summary}</p>}
      {run.error && <pre className="code error">{run.error}</pre>}

      {d.trigger !== null && (
        <section className="step">
          <h2>Trigger</h2>
          <Block value={d.trigger} label="Trigger message" />
        </section>
      )}

      {d.steps.map((s) => (
        <section key={s.step} className="step">
          <h2>
            Step {s.step}
            {s.stats && (
              <span className="muted small">
                {" "}· {s.stats.promptTokens.toLocaleString()} in ({s.stats.cachedTokens.toLocaleString()} cached) / {s.stats.completionTokens.toLocaleString()} out
                · {usd(s.stats.costUsd, { digits: 4 })} · {(s.stats.latencyMs / 1000).toFixed(1)}s
              </span>
            )}
          </h2>
          {s.text && <blockquote className="thought">{s.text}</blockquote>}
          {s.tools.map((t) => (
            <div key={t.id} className={`tool ${t.isError ? "tool-error" : ""}`}>
              <h3>
                <span aria-label={t.isError === null ? "not run" : t.isError ? "error" : "ok"}>{t.isError === null ? "?" : t.isError ? "✗" : "✓"}</span>{" "}
                <code>{t.name}</code>{t.durationMs !== null && <span className="muted small"> · {t.durationMs}ms</span>}
              </h3>
              <Block value={t.input} label="Input" />
              {t.output !== null && <><p className="muted small">Result</p><Block value={t.output} label="Result" /></>}
            </div>
          ))}
        </section>
      ))}

      {d.failedCalls.map((c, i) => (
        <section key={i} className="step">
          <h2>Step {c.step}: model call failed</h2>
          <pre className="code error">{c.error}</pre>
        </section>
      ))}
    </main>
  );
}
