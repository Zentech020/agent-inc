export function usd(n: number, opts: { sign?: boolean; digits?: number } = {}): string {
  const digits = opts.digits ?? 2;
  const abs = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  const neg = n < 0 && Number(abs.replace(/,/g, "")) !== 0;
  if (neg) return `−$${abs}`;
  return opts.sign && n > 0 ? `+$${abs}` : `$${abs}`;
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function dateTime(iso: string, tz: string): string {
  return new Date(iso).toLocaleString("en-GB", { timeZone: tz, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Categorical series colors (validated for the dark surface): agent identity, fixed by roster order. */
export const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)"] as const;
export const seriesColor = (slot: number) => SERIES[slot % SERIES.length]!;
