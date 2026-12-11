import type { RunLogger } from "./logger";

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
};

const short = (v: unknown, n = 400) => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

export const consoleLogger: RunLogger = {
  runStart(e) {
    console.log(c.bold(`\n▶ run ${e.runId}  agent=${e.agentId}  model=${e.model}  trigger=${e.trigger}${e.dryRun ? "  [DRY RUN]" : ""}`));
  },
  modelCall(e) {
    console.log(c.dim(`  · step ${e.step}: ${e.promptTokens} in (${e.cachedTokens} cached) / ${e.completionTokens} out, $${e.costUsd.toFixed(5)}, ${e.latencyMs}ms`));
  },
  assistant(e) {
    const text = typeof e.message.content === "string" ? e.message.content.trim() : "";
    if (text) console.log(c.cyan(`  🤖 ${text}`));
  },
  toolCall(e) {
    const mark = e.isError ? c.red("✗") : c.green("✓");
    console.log(`  ${mark} ${c.bold(e.name)}(${short(e.input, 200)}) ${c.dim(`${e.durationMs}ms`)}`);
    console.log(c.dim(`    → ${short(e.output)}`));
  },
  runEnd(e) {
    const col = e.status === "completed" ? c.green : e.status === "failed" ? c.red : c.yellow;
    console.log(col(`■ ${e.status} (${e.stopReason ?? "-"}) after ${e.steps} steps, $${e.costUsd.toFixed(5)}`));
    if (e.summary) console.log(`  summary: ${e.summary}`);
  },
};
