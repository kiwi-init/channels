import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dmPlan } from "../../../packages/app/src/dm-plan.ts";
import type { Aim } from "../../../packages/app/src/dm.ts";
import { fold, rosterOf, type ChannelState } from "../../../packages/core/src/state.ts";

type Seat = Parameters<typeof rosterOf>[0][number] & { xpk: string };
const seat = (name: string, pk: string, more: object = {}): Seat => ({ name, pk, xpk: `x-${pk}`, kind: "human", owner: false, at: 1, active: true, ...more });
const of = (user: string, handle: string) => ({ sponsor: { user, name: user, handle } });

const jon = [seat("jon", "jon", { owner: true }), seat("jon-2", "jon-2", of("u-jon", "jon"))];
const ana = seat("ana", "ana", of("u-ana", "ana"));
const phone = seat("ana-2", "ana-2", of("u-ana", "ana"));
const bo = seat("bo", "bo", of("u-bo", "bo"));
const gone = { active: false };
const agent = { kind: "agent" as const, ...of("u-jon", "jon") };

const rosters: Record<string, Seat[]> = {
  "ana and bo": [...jon, ana, bo],
  "ana on two devices": [...jon, ana, phone, bo],
  "ana without a key": [...jon, { ...ana, xpk: "" }, bo],
  "ana has left": [...jon, { ...ana, ...gone }, bo],
  "ana has left on one device": [...jon, { ...ana, ...gone }, phone, bo],
  "nobody is ana": [...jon, bo],
  "ana is an agent": [...jon, { ...ana, ...agent }, bo],
  "ana came back with a new key": [...jon, { ...ana, ...gone }, seat("ana", "ana-new", of("u-ana", "ana")), bo],
  "somebody else is ana now": [...jon, { ...ana, ...gone }, seat("ana", "other", of("u-other", "ana")), bo],
  "an agent is ana now": [...jon, { ...ana, ...gone }, seat("ana", "bot", agent), bo],
  "ana was an agent": [...jon, seat("ana", "bot", { ...agent, ...gone }), ana, bo],
  "ana has no account": [...jon, seat("ana", "ana"), bo],
};
const member = (...names: string[]) => names.map((name) => ({ name, pk: name }));
const room = (id: string, members: { name: string; pk: string }[], more: object) => ({ id, name: "", createdBy: "jon", at: 1, members, ...more });
const dm = { dm: true };
const rooms: Record<string, ReturnType<typeof room>[]> = {
  none: [],
  "with ana": [room("r1", member("jon", "jon-2", "ana"), dm)],
  "with ana's other device": [room("r1", member("jon", "ana-2"), dm)],
  "with bo first, then twice with ana": [room("r0", member("jon", "bo"), dm), room("r1", member("ana", "jon"), dm), room("r2", member("jon", "ana"), dm)],
  "between ana and bo": [room("r1", member("ana", "bo"), dm)],
  "an ordinary one with ana": [room("r1", member("jon", "ana"), {})],
  "jon's own": [room("r1", member("jon", "jon-2"), { self: true })],
  "with the new ana": [room("r1", [...member("jon"), { name: "ana", pk: "ana-new" }], dm)],
};
const aims: (Aim | null)[] = [null, { pk: "ana", person: true }, { pk: "ana-new", person: true }, { pk: "bot", person: false }, { pk: "unknown", person: true }];

const lists = Object.entries(rosters).map(([name, roster]) => ({ name, roster, members: [...fold([], rosterOf(roster)).members] }));
const sets = Object.entries(rooms).map(([name, list]) => ({ name, rooms: list.map((r) => [r.id, r] as const) }));
const cases = lists.flatMap(({ roster, members }, list) =>
  sets.flatMap((set, at) =>
    aims.map((aim) => {
      const state = { members: new Map(members), rooms: new Map(set.rooms) as unknown as ChannelState["rooms"] };
      return { list, rooms: at, aim, want: dmPlan({ me: "jon", state, roster }, "ana", aim ? { aim } : {}) };
    }),
  ),
);

const part = (name: string, all: object[]): string => ` "${name}": [\n  ${all.map((x) => JSON.stringify(x)).join(",\n  ")}\n ]`;
writeFileSync(join(import.meta.dir, "dm_plan.json"), `{\n${[part("lists", lists), part("rooms", sets), part("cases", cases)].join(",\n")}\n}\n`);
