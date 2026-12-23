import { describe, expect, test } from "bun:test";
import { endWords, finishedAgents, isEnded } from "@kiwi/core/finished.ts";
import type { ChannelState } from "@kiwi/core/state.ts";

const member = (name: string, more: Record<string, unknown> = {}) => [name, { name, kind: "agent", active: true, owner: false, ...more }] as const;
const task = (id: number, owner: string, state: string, more: Record<string, unknown> = {}) => [id, { id, owner, state, ...more }] as const;

const state = (members: ReturnType<typeof member>[], tasks: ReturnType<typeof task>[]) => ({ members: new Map(members), tasks: new Map(tasks) }) as unknown as Pick<ChannelState, "members" | "tasks">;

describe("T705: which spawned agents have finished", () => {
  test("a spawned agent whose every task is done, cancelled or archived has finished; one with open work or none yet hasn't", () => {
    const s = state(
      [member("fox"), member("owl"), member("elk"), member("yak"), member("gnu", { active: false }), member("jow", { kind: "human" })],
      [
        task(1, "fox", "done"),
        task(2, "fox", "todo", { cancelled: true }),
        task(3, "owl", "done"),
        task(4, "owl", "doing"),
        task(5, "yak", "review", { archived: true }),
        task(6, "gnu", "done"),
        task(7, "jow", "done"),
      ],
    );
    expect(finishedAgents(s, ["fox", "owl", "elk", "yak", "gnu", "jow", "fox"])).toEqual([
      { name: "fox", tasks: [1, 2] },
      { name: "yak", tasks: [5] },
    ]);
    expect(finishedAgents(s, ["owl"])).toEqual([]);
  });

  test("an agent is ended while its note is there and it hasn't joined again since", () => {
    const s = (joined: number) => ({ members: new Map([member("fox", { joined })]), facts: new Map([["ended.fox", { ts: 100 }]]) }) as unknown as Parameters<typeof isEnded>[0];
    expect(isEnded(s(50), "fox")).toBe(true);
    expect(isEnded(s(110), "fox")).toBe(false);
    expect(isEnded(s(50), "owl")).toBe(false);
  });

  test("a stopped agent reads as stopped, an ended one with its reason, and neither once it joined again", () => {
    const s = (value: string, joined = 50) => ({ members: new Map([member("fox", { joined })]), facts: new Map([["ended.fox", { ts: 100, value }]]) }) as unknown as Parameters<typeof endWords>[0];
    expect(endWords(s("stopped"), "fox")).toBe("stopped");
    expect(endWords(s("T3 is\ndone"), "fox")).toBe("ended: T3 is done");
    expect(endWords(s("stopped", 110), "fox")).toBeNull();
  });
});
