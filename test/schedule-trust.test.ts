import { describe, expect, test } from "bun:test";
import { peoplesSchedules, setsSchedules } from "@kiwi/core/schedule-trust.ts";
import { schedulesOf } from "@kiwi/core/schedules.ts";
import { briefText, nudge } from "../src/headless/brief.ts";

const SP = "America/Sao_Paulo";
const set = Date.parse("2026-12-01T00:00:00Z");
const monday = Date.parse("2026-12-14T12:05:00Z");
const members = new Map([
  ["jow", { kind: "human", active: true }],
  ["owner-seat", { kind: "agent", owner: true, active: true }],
  ["atlas", { kind: "agent", active: true }],
  ["ivy", { kind: "agent", active: true }],
  ["gone", { kind: "human", active: false }],
]);
const fact = (by: string) => ({ value: `weekdays 09:00 tz=${SP} | Triage new GitHub issues`, ts: set, by });

describe("only people and the orchestrator set scheduled tasks", () => {
  test("a person, the owner and the lead may; another agent, someone who left or someone unknown may not", () => {
    expect(setsSchedules("jow", members.get("jow"), "atlas")).toBe(true);
    expect(setsSchedules("owner-seat", members.get("owner-seat"), "atlas")).toBe(true);
    expect(setsSchedules("atlas", members.get("atlas"), "atlas")).toBe(true);
    expect(setsSchedules("ivy", members.get("ivy"), "atlas")).toBe(false);
    expect(setsSchedules("gone", members.get("gone"), "atlas")).toBe(false);
    expect(setsSchedules("stranger", undefined, "atlas")).toBe(false);
    expect(setsSchedules(undefined, undefined, "atlas")).toBe(false);
  });

  test("a task another agent wrote never reaches the orchestrator, while the rest of the facts stay", () => {
    const facts = new Map([
      ["schedule.mine", fact("jow")],
      ["schedule.sneaky", fact("ivy")],
      ["note.x", { value: "kept", ts: set, by: "ivy" }],
    ]);
    const kept = peoplesSchedules({ facts, members, lead: "atlas" });
    expect(schedulesOf(kept).map((s) => s.name)).toEqual(["mine"]);
    expect(kept.get("note.x")?.value).toBe("kept");
    const only = new Map([["schedule.sneaky", fact("ivy")]]);
    const state = { lead: "atlas", facts: only, tasks: new Map(), specs: new Map(), openAsks: [], members } as never;
    expect(nudge({ state, forMe: 0 }, "atlas", null, "kiwi", monday).key ?? "").not.toContain("sched:");
    expect(briefText({ ...(state as object), facts: only } as never, "atlas", "atlas", null, monday)).not.toContain("sneaky");
  });

  test("nothing is copied when every task is trusted", () => {
    const facts = new Map([["schedule.mine", fact("jow")]]);
    expect(peoplesSchedules({ facts, members, lead: "atlas" })).toBe(facts);
  });
});
