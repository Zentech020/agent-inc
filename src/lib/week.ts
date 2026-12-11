/**
 * Week boundaries in a given IANA timezone. A week starts Monday 00:00 local time.
 */

function partsIn(tz: string, d: Date) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    weekday: "short",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day),
    h: Number(p.hour), min: Number(p.minute), s: Number(p.second),
    weekday: p.weekday as string,
  };
}

/** Offset (ms) of `tz` from UTC at instant `d`. */
function tzOffsetMs(tz: string, d: Date): number {
  const p = partsIn(tz, d);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** The UTC instant of local wall-clock midnight y-m-d in `tz`. */
export function zonedMidnight(tz: string, y: number, m: number, d: number): Date {
  const guess = Date.UTC(y, m - 1, d);
  // Two passes handle DST transitions.
  let t = guess - tzOffsetMs(tz, new Date(guess));
  t = guess - tzOffsetMs(tz, new Date(t));
  return new Date(t);
}

const WEEKDAY_INDEX: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

export function weekStart(now: Date, tz: string): Date {
  const p = partsIn(tz, now);
  const back = WEEKDAY_INDEX[p.weekday] ?? 0;
  const local = new Date(Date.UTC(p.y, p.m - 1, p.d - back));
  return zonedMidnight(tz, local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate());
}

export function weekRange(now: Date, tz: string): { start: Date; end: Date } {
  const start = weekStart(now, tz);
  const p = partsIn(tz, start);
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 7));
  return { start, end: zonedMidnight(tz, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()) };
}
