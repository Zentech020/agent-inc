/** Print a run as a readable transcript: pnpm replay <runId> [--full] [--out file.md] */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { createDb } from "../src/db/client";
import { renderTranscript } from "../src/replay/transcript";

const args = process.argv.slice(2);
const runId = args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--out");
const outIdx = args.indexOf("--out");
if (!runId) {
  console.error("usage: pnpm replay <runId> [--full] [--out file.md]");
  process.exit(1);
}
const h = await createDb();
try {
  const md = await renderTranscript(h.db, runId, { full: args.includes("--full") });
  if (outIdx >= 0 && args[outIdx + 1]) writeFileSync(args[outIdx + 1]!, md);
  else process.stdout.write(md);
} finally {
  await h.close();
}
