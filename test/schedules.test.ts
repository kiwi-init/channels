import { describe, expect, test } from "bun:test";
import { dueSchedules, editedSchedule, lastRun, nextRun, readSchedule, readWhen, SCHEDULE_PROMPT_MAX, scheduleText, whenText } from "@kiwi/core/schedules.ts";
import { nudge, scheduledRun } from "../src/headless/brief.ts";

const SP = "America/Sao_Paulo";
const at = (iso: string) => Date.parse(iso);

describe("when a scheduled task runs", () => {
  test("daily, weekdays, weekends, day lists and hourly read and write back", () => {
    expect(readWhen(`weekdays 09:00 tz=${SP}`)).toEqual({ kind: "daily", days: ["mon", "tue", "wed", "thu", "fri"], at: "09:00", tz: SP });
    expect(whenText(readWhen(`weekdays 09:00 tz=${SP}`)!)).toBe(`weekdays 09:00 tz=${SP}`);
    expect(whenText(readWhen("09:30")!)).toBe("daily 09:30 tz=UTC");
    expect(whenText(readWhen("Friday,monday 14:00")!)).toBe("mon,fri 14:00 tz=UTC");
    expect(whenText(readWhen("hourly :15")!)).toBe("hourly :15 tz=UTC");
    expect(readWhen("weekdays 25:00")).toBeNull();
    expect(readWhen("someday 09:00")).toBeNull();
    expect(readWhen("daily 09:00 tz=Mars/Base")).toBeNull();
  });

  test("a schedule is WHEN | prompt, with off for paused", () => {
    const s = readSchedule("triage", `weekdays 09:00 tz=${SP} off | Triage new GitHub issues`);
    expect(s).toEqual({ name: "triage", when: readWhen(`weekdays 09:00 tz=${SP}`)!, prompt: "Triage new GitHub issues", off: true });
    expect(scheduleText(s!)).toBe(`weekdays 09:00 tz=${SP} off | Triage new GitHub issues`);
    expect(readSchedule("triage", "weekdays 09:00")).toBeNull();
    expect(readSchedule("Bad Name", "daily 09:00 | x")).toBeNull();
  });

  test("the last and next runs follow the zone and skip days that don't match", () => {
    const w = readWhen(`weekdays 09:00 tz=${SP}`)!;
    const friEvening = at("2026-12-11T23:00:00Z");
    expect(lastRun(w, friEvening)).toEqual({ id: "2026-12-11T09:00", due: at("2026-12-11T12:00:00Z") });
    expect(nextRun(w, friEvening)).toEqual({ id: "2026-12-14T09:00", due: at("2026-12-14T12:00:00Z") });
    const h = readWhen("hourly :15 tz=UTC")!;
    expect(nextRun(h, at("2026-12-14T10:20:00Z"))?.due).toBe(at("2026-12-14T11:15:00Z"));
  });

  test("hourly runs step over a clock change and keep to half-hour zones", () => {
    const ny = readWhen("hourly :30 tz=America/New_York")!;
    const beforeSpring = at("2026-03-08T06:50:00Z");
    expect(lastRun(ny, beforeSpring)).toEqual({ id: "2026-03-08T01:30", due: at("2026-03-08T06:30:00Z") });
    expect(nextRun(ny, beforeSpring)).toEqual({ id: "2026-03-08T03:30", due: at("2026-03-08T07:30:00Z") });
    const india = readWhen("hourly :00 tz=Asia/Kolkata")!;
    expect(nextRun(india, at("2026-12-14T10:20:00Z"))).toEqual({ id: "2026-12-14T16:00", due: at("2026-12-14T10:30:00Z") });
    expect(lastRun(india, at("2026-12-14T10:20:00Z"))).toEqual({ id: "2026-12-14T15:00", due: at("2026-12-14T09:30:00Z") });
  });

  test("an hourly schedule's next and last runs are cheap enough to read on every render", () => {
    const h = readWhen("hourly :15 tz=America/Sao_Paulo")!;
    const now = at("2026-12-14T10:20:00Z");
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      lastRun(h, now);
      nextRun(h, now);
    }
    expect((performance.now() - t0) / 100).toBeLessThan(2);
  });
});

describe("the orchestrator gets a scheduled task once when it's due", () => {
  const set = at("2026-12-01T00:00:00Z");
  const facts = (ran?: string) =>
    new Map([
      ["schedule.triage", { value: `weekdays 09:00 tz=${SP} | Triage new GitHub issues`, ts: set, by: "jow" }],
      ["schedule.paused", { value: `daily 09:00 tz=${SP} off | never`, ts: set, by: "jow" }],
      ...(ran ? [["schedule-ran.triage", { value: ran, ts: set }] as const] : []),
    ]);

  test("due after its time, not once it ran, not when long missed, not before it was set", () => {
    const mon = at("2026-12-14T12:05:00Z");
    expect(dueSchedules(facts(), mon).map((d) => [d.schedule.name, d.run.id])).toEqual([["triage", "2026-12-14T09:00"]]);
    expect(dueSchedules(facts("2026-12-14T09:00"), mon)).toEqual([]);
    expect(dueSchedules(facts(), at("2026-12-14T19:00:00Z"))).toEqual([]);
    const fresh = new Map([["schedule.triage", { value: `weekdays 09:00 tz=${SP} | x`, ts: at("2026-12-14T12:30:00Z") }]]);
    expect(dueSchedules(fresh, at("2026-12-14T12:40:00Z"))).toEqual([]);
  });

  test("the lead's nudge carries it with a key the runner marks as run; other agents never get it", () => {
    const state = { lead: "atlas", facts: facts(), tasks: new Map(), specs: new Map(), members: new Map([["jow", { kind: "human", active: true }]]) } as never;
    const n = nudge({ state, forMe: 0 }, "atlas", null, "kiwi", at("2026-12-14T12:05:00Z"));
    expect(n.key).toBe("sched:triage@2026-12-14T09:00");
    expect(n.text).toContain("Triage new GitHub issues");
    expect(scheduledRun(n.key)).toEqual({ name: "triage", id: "2026-12-14T09:00" });
    expect(scheduledRun("coding:T7")).toBeNull();
    expect(nudge({ state, forMe: 0 }, "ivy", null, "kiwi", at("2026-12-14T12:05:00Z")).key ?? "").not.toContain("sched:");
  });
});

describe("editing a scheduled task", () => {
  const when = readWhen(`weekdays 10:00 tz=${SP}`)!;
  test("a paused task stays paused when its time or words change", () => {
    expect(editedSchedule({ off: true }, when, "Triage")).toEqual({ when, prompt: "Triage", off: true });
    expect(editedSchedule({}, when, "Triage")).toEqual({ when, prompt: "Triage" });
    expect(editedSchedule(undefined, when, "  Triage  ")).toEqual({ when, prompt: "Triage" });
  });
  test("a task too long to read back is refused instead of saved and lost", () => {
    const long = "x".repeat(SCHEDULE_PROMPT_MAX + 1);
    expect(readSchedule("t", `daily 09:00 | ${long}`)).toBeNull();
    expect(editedSchedule(undefined, when, long)).toHaveProperty("why");
    expect(editedSchedule(undefined, when, "   ")).toHaveProperty("why");
    const fits = editedSchedule(undefined, when, "x".repeat(SCHEDULE_PROMPT_MAX));
    if ("why" in fits) throw new Error(fits.why);
    expect(readSchedule("t", scheduleText(fits))?.prompt.length).toBe(SCHEDULE_PROMPT_MAX);
  });
});
