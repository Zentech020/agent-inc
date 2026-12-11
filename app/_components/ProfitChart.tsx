"use client";

import { useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { ProfitSeries } from "@/web/queries";
import { seriesColor, usd } from "./format";

const W = 760;
const H = 260;
const M = { top: 12, right: 150, bottom: 28, left: 56 };
const PW = W - M.left - M.right;
const PH = H - M.top - M.bottom;

function niceTicks(min: number, max: number, count = 4): number[] {
  const span = max - min || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

export function ProfitChart({ data, tz }: { data: ProfitSeries; tz: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const n = data.times.length;

  const geo = useMemo(() => {
    const all = data.agents.flatMap((a) => a.values);
    const lo = Math.min(0, ...all);
    const hi = Math.max(0, ...all);
    const pad = (hi - lo || 1) * 0.08;
    const ticks = niceTicks(lo - pad, hi + pad);
    const y0 = Math.min(lo - pad, ticks[0] ?? lo);
    const y1 = Math.max(hi + pad, ticks[ticks.length - 1] ?? hi);
    const x = (i: number) => M.left + (n <= 1 ? PW : (i / (n - 1)) * PW);
    const y = (v: number) => M.top + PH - ((v - y0) / (y1 - y0 || 1)) * PH;
    return { ticks, x, y };
  }, [data, n]);

  if (n < 2) return <p className="muted empty">No money has moved yet. The chart starts with the first model call.</p>;

  const fmtTime = (iso: string) =>
    new Date(iso).toLocaleString("en-GB", data.bucket === "hour"
      ? { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit" }
      : { timeZone: tz, day: "numeric", month: "short" });

  // Up to 4 x labels, at least ~120px apart, always including both ends.
  const xTicks = [...new Set([0, Math.round((n - 1) / 3), Math.round((2 * (n - 1)) / 3), n - 1])]
    .filter((i, k, all) => k === 0 || i === n - 1 ? true : geo.x(i) - geo.x(all[k - 1]!) >= 120 && geo.x(n - 1) - geo.x(i) >= 120);

  // End labels: one per agent, nudged apart so they never overlap.
  const ends = data.agents
    .map((a) => ({ a, v: a.values[n - 1] ?? 0, y: geo.y(a.values[n - 1] ?? 0) }))
    .sort((p, q) => p.y - q.y);
  for (let i = 1; i < ends.length; i++) ends[i]!.y = Math.max(ends[i]!.y, ends[i - 1]!.y + 36);

  const pick = (clientX: number) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r) return;
    const px = ((clientX - r.left) / r.width) * W;
    setHover(Math.max(0, Math.min(n - 1, Math.round(((px - M.left) / PW) * (n - 1)))));
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowLeft") setHover((h) => Math.max(0, (h ?? n - 1) - 1));
    else if (e.key === "ArrowRight") setHover((h) => Math.min(n - 1, (h ?? n - 1) + 1));
    else if (e.key === "Escape") setHover(null);
  };

  const hx = hover !== null ? geo.x(hover) : 0;
  const tipLeft = hover !== null ? `${Math.min(80, Math.max(14, (hx / W) * 100))}%` : "0"; // keep the tooltip inside the card
  const rows = hover !== null
    ? data.agents.map((a) => ({ a, v: a.values[hover] ?? 0 })).sort((p, q) => q.v - p.v)
    : [];

  // Table view: at most ~14 evenly spaced points.
  const stride = Math.max(1, Math.ceil(n / 14));
  const tableIdx = data.times.map((_, i) => i).filter((i) => i % stride === 0 || i === n - 1);

  return (
    <div className="chart">
      <ul className="legend">
        {data.agents.map((a) => (
          <li key={a.id}><span className="swatch" style={{ background: seriesColor(a.slot) }} />{a.displayName}</li>
        ))}
      </ul>
      <div className="chart-plot">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label="Cumulative profit per agent over time"
          tabIndex={0}
          onPointerMove={(e: PointerEvent) => pick(e.clientX)}
          onPointerLeave={() => setHover(null)}
          onKeyDown={onKey}
          onBlur={() => setHover(null)}
        >
          {geo.ticks.map((t) => (
            <g key={t}>
              <line x1={M.left} x2={M.left + PW} y1={geo.y(t)} y2={geo.y(t)} className={t === 0 ? "axis-zero" : "grid"} />
              <text x={M.left - 8} y={geo.y(t)} className="tick" textAnchor="end" dominantBaseline="middle">{usd(t, { digits: Math.abs(t) < 10 ? 2 : 0 })}</text>
            </g>
          ))}
          {xTicks.map((i, k) => (
            <text key={k} x={geo.x(i)} y={H - 8} className="tick" textAnchor={k === 0 ? "start" : k === xTicks.length - 1 ? "end" : "middle"}>{fmtTime(data.times[i]!)}</text>
          ))}
          {data.agents.map((a) => (
            <polyline
              key={a.id}
              fill="none"
              stroke={seriesColor(a.slot)}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={a.values.map((v, i) => `${geo.x(i)},${geo.y(v)}`).join(" ")}
            />
          ))}
          {ends.map(({ a, v, y }) => (
            <g key={a.id}>
              <circle cx={geo.x(n - 1)} cy={geo.y(v)} r={4} fill={seriesColor(a.slot)} className="ring" />
              <text x={M.left + PW + 12} y={y - 6} className="end-name" dominantBaseline="middle">{a.displayName}</text>
              <text x={M.left + PW + 12} y={y + 9} className="end-value" dominantBaseline="middle">{usd(v, { sign: true })}</text>
            </g>
          ))}
          {hover !== null && (
            <g>
              <line x1={hx} x2={hx} y1={M.top} y2={M.top + PH} className="crosshair" />
              {data.agents.map((a) => (
                <circle key={a.id} cx={hx} cy={geo.y(a.values[hover] ?? 0)} r={4} fill={seriesColor(a.slot)} className="ring" />
              ))}
            </g>
          )}
        </svg>
        {hover !== null && (
          <div className="tooltip" style={{ left: tipLeft }} role="status">
            <div className="tooltip-time">{fmtTime(data.times[hover]!)}</div>
            {rows.map(({ a, v }) => (
              <div key={a.id} className="tooltip-row">
                <span className="swatch" style={{ background: seriesColor(a.slot) }} />
                <span>{a.displayName}</span>
                <span className="num">{usd(v, { sign: true })}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      <details className="table-view">
        <summary>Show as table</summary>
        <table>
          <thead>
            <tr><th>Time</th>{data.agents.map((a) => <th key={a.id} className="num">{a.displayName}</th>)}</tr>
          </thead>
          <tbody>
            {tableIdx.map((i) => (
              <tr key={i}>
                <td>{fmtTime(data.times[i]!)}</td>
                {data.agents.map((a) => <td key={a.id} className="num">{usd(a.values[i] ?? 0, { sign: true })}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
