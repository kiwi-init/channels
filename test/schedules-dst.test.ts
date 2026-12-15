import { describe, expect, test } from "bun:test";
import { lastRun, nextRun, readWhen, type When } from "@kiwi/core/schedules.ts";

const when = (text: string): When => {
  const w = readWhen(text);
  if (!w) throw new Error(`can't read ${text}`);
  return w;
};

describe("a daily task around a daylight-saving change", () => {
  test("the night before clocks spring forward, the next run is the next morning, not a day later", () => {
    const saturdayLate = Date.parse("2026-03-08T04:30:00Z");
    expect(nextRun(when("daily 09:00 tz=America/New_York"), saturdayLate)).toEqual({ id: "2026-03-08T09:00", due: Date.parse("2026-03-08T13:00:00Z") });
    expect(nextRun(when("sun 09:00 tz=America/New_York"), saturdayLate)?.id).toBe("2026-03-08T09:00");
  });

  test("just after midnight following the short day, the run late the evening before is still the last one", () => {
    const mondayEarly = Date.parse("2026-03-09T04:10:00Z");
    expect(lastRun(when("daily 23:50 tz=America/New_York"), mondayEarly)).toEqual({ id: "2026-03-08T23:50", due: Date.parse("2026-03-09T03:50:00Z") });
  });

  test("the long day when clocks fall back is listed once", () => {
    const mondayEarly = Date.parse("2026-11-02T05:10:00Z");
    expect(lastRun(when("daily 23:50 tz=America/New_York"), mondayEarly)?.id).toBe("2026-11-01T23:50");
    expect(nextRun(when("daily 09:00 tz=America/New_York"), Date.parse("2026-10-31T23:00:00Z"))?.id).toBe("2026-11-01T09:00");
  });
});
