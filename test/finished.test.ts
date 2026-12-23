import { describe, expect, test } from "bun:test";
import { backAfterEnd, endedNow, finishedAgents, isEnded } from "@kiwi/core/finished.ts";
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

  test("an ended agent stays ended until it takes a turn begun after the end, or joins again", () => {
    const turn = (at: number, session = "s1") => ({ at, session });
    expect(endedNow({ at: 100 }, [])).toBe(true);
    expect(endedNow({ at: 100 }, [turn(90)])).toBe(true);
    expect(endedNow({ at: 100 }, [turn(90), turn(120)])).toBe(true);
    expect(endedNow({ at: 100 }, [turn(120)])).toBe(true);
    expect(endedNow({ at: 100 }, [turn(90), turn(120, "s2")])).toBe(false);
    expect(endedNow({ at: 100 }, [turn(90), turn(120), turn(130)])).toBe(false);
    expect(endedNow({ at: 100 }, [], 110)).toBe(false);
    expect(endedNow(undefined, [turn(50)])).toBe(false);
  });

  test("the channel's state says the same: the end holds until a turn from another session, a second turn, or a new join", () => {
    const ended = { seq: 10 };
    expect(backAfterEnd(ended, undefined, "s1")).toBe(false);
    expect(backAfterEnd(ended, { seq: 9, session: "s1" }, "s1")).toBe(false);
    expect(backAfterEnd(ended, { seq: 9, session: "s1" }, "s2")).toBe(true);
    expect(backAfterEnd(ended, { seq: 11, session: "s1" }, "s1")).toBe(true);
    const s = (joined: number) => ({ members: new Map([member("fox", { joined })]), facts: new Map([["ended.fox", { ts: 100 }]]) }) as unknown as Parameters<typeof isEnded>[0];
    expect(isEnded(s(50), "fox")).toBe(true);
    expect(isEnded(s(110), "fox")).toBe(false);
    expect(isEnded(s(50), "owl")).toBe(false);
  });
});
