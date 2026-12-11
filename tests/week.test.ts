import { describe, expect, it } from "vitest";
import { weekRange, weekStart } from "../src/lib/week";

const TZ = "Europe/Amsterdam";

describe("weekStart (Mon 00:00 Amsterdam)", () => {
  it("winter (CET, UTC+1)", () => {
    expect(weekStart(new Date("2026-12-11T20:00:00Z"), TZ).toISOString()).toBe("2026-12-06T23:00:00.000Z");
  });
  it("summer (CEST, UTC+2)", () => {
    expect(weekStart(new Date("2026-07-15T12:00:00Z"), TZ).toISOString()).toBe("2026-07-12T22:00:00.000Z");
  });
  it("Sunday 23:30 local still belongs to the previous Monday", () => {
    // Sunday 2026-12-13 23:30 CET = 22:30Z
    expect(weekStart(new Date("2026-12-13T22:30:00Z"), TZ).toISOString()).toBe("2026-12-06T23:00:00.000Z");
  });
  it("Monday 00:00 local starts a new week", () => {
    expect(weekStart(new Date("2026-12-13T23:00:00Z"), TZ).toISOString()).toBe("2026-12-13T23:00:00.000Z");
  });
  it("week spanning the DST switch is 167 hours long", () => {
    // DST starts Sunday 2027-03-28
    const r = weekRange(new Date("2027-03-25T12:00:00Z"), TZ);
    expect(r.start.toISOString()).toBe("2027-03-21T23:00:00.000Z");
    expect(r.end.toISOString()).toBe("2027-03-28T22:00:00.000Z");
  });
});
