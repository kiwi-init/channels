import { describe, expect, test } from "bun:test";
import { endedNow, finishedAgents } from "@kiwi/core/finished.ts";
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

  test("an ended agent stays ended until it takes a turn after the end", () => {
    expect(endedNow({ at: 100 }, undefined)).toBe(true);
    expect(endedNow({ at: 100 }, 90)).toBe(true);
    expect(endedNow({ at: 100 }, 120)).toBe(false);
    expect(endedNow(undefined, 50)).toBe(false);
  });
});
