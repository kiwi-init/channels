import { expect, test } from "bun:test";
import { dmPlan } from "@kiwi/app/dm-plan.ts";
import type { ChannelState } from "@kiwi/core/state.ts";
import v from "../rust/kiwi-core/vectors/dm_plan.json";

test("the app answers the cases the Rust command is checked against", () => {
  for (const c of v.cases) {
    const list = v.lists[c.list]!;
    const rooms = v.rooms[c.rooms]!;
    const state = { members: new Map(list.members as never), rooms: new Map(rooms.rooms as never) } as Pick<ChannelState, "members" | "rooms">;
    const plan = dmPlan({ me: "jon", state, roster: list.roster as never }, "ana", c.aim ? { aim: c.aim } : {});
    expect([list.name, rooms.name, c.aim, plan as unknown]).toEqual([list.name, rooms.name, c.aim, c.want]);
  }
  expect(new Set(v.cases.map(({ want }) => want.why ?? want.kind))).toEqual(new Set(["room", "open", "make", "left", "old", "other", "unclear"]));
});
