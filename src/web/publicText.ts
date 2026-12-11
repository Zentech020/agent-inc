/**
 * Agent-written text shown on public pages (/live, /shop). Agents are told everything is public,
 * but they may still quote a customer's address; buyer details never reach a public page.
 */
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export function publicText(s: string | null | undefined, max = 600): string {
  if (!s) return "";
  const clean = s.replace(EMAIL, "[email]").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}
