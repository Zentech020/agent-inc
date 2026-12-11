/**
 * Secrets never enter model context or public logs. Any value of a secret-looking env var
 * is replaced wherever it appears in text sent to the model or stored as tool output.
 */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASS|DATABASE_URL|WEBHOOK|DSN|PRIVATE)/i;

let cached: string[] | null = null;

function secretValues(): string[] {
  if (cached) return cached;
  cached = Object.entries(process.env)
    .filter(([k, v]) => SECRET_NAME.test(k) && typeof v === "string" && v.length >= 8)
    .map(([, v]) => v as string)
    .sort((a, b) => b.length - a.length);
  return cached;
}

/** For tests or after env changes. */
export function resetSecretCache(): void {
  cached = null;
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const v of secretValues()) if (out.includes(v)) out = out.split(v).join("[REDACTED]");
  return out;
}

/** Redact inside any JSON-able value. */
export function redactValue<T>(value: T): T {
  if (value === null || value === undefined) return value;
  const s = JSON.stringify(value);
  const r = redactSecrets(s);
  return r === s ? value : (JSON.parse(r) as T);
}
