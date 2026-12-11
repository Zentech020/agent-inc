import { MockProvider, type MockTurn } from "./mock";

/** A scripted "agent" for offline dry-runs: exercises memory, scorecard, an error path, and end_run. */
export function demoProvider(): MockProvider {
  const turns: MockTurn[] = [
    { content: "Starting my nightly review. Checking the numbers first.", toolCalls: [{ name: "get_scorecard", args: {} }] },
    { toolCalls: [{ name: "memory_read", args: { name: "notes.md" } }] },
    // Deliberately invalid call: shows that tool errors come back as results.
    { toolCalls: [{ name: "memory_read", args: { name: "secrets.md" } }] },
    {
      content: "No revenue yet. First idea: a niche checklist product. Writing it down.",
      toolCalls: [
        { name: "memory_append", args: { name: "notes.md", text: "- Idea: freelancer invoicing checklist ($9). Validate demand first." } },
        { name: "log_note", args: { text: "Day 1. $0 revenue, zero products, one idea. Validating before building." } },
      ],
    },
    { toolCalls: [{ name: "end_run", args: { summary: "Reviewed scorecard (no revenue yet), logged a product idea to notes.md, posted a log note." } }] },
  ];
  return MockProvider.fromTurns(turns);
}
