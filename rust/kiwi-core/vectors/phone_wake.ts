import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { wakeList, type WakeSend } from "../../../packages/core/src/phone-wake.ts";
import { fold, rosterOf, type ChannelState } from "../../../packages/core/src/state.ts";

type Seat = Parameters<typeof rosterOf>[0][number];
const seat = (name: string, more: object = {}): Seat => ({ name, pk: name, kind: "human", owner: false, at: 1, active: true, ...more });
const of = (user: string, handle: string) => ({ sponsor: { user, name: user, handle } });
const gone = { active: false };

const roster = [
  seat("jon", { owner: true }),
  seat("jon-2", of("u-jon", "jon")),
  seat("ana", of("u-ana", "ana")),
  seat("ana-2", of("u-ana", "ana")),
  seat("ana-old", { ...of("u-ana", "ana"), ...gone }),
  seat("bo", { ...of("u-bo", "bo"), ...gone, answersDecisions: true }),
  seat("bo-2", of("u-bo", "bo")),
  seat("eve", { ...of("u-eve", "eve"), ...gone }),
  seat("cal"),
  seat("kit", { ...of("u-bo", "bo"), ...gone, pk: "kit-before" }),
  seat("kit", of("u-kit", "kit")),
  seat("bot", { kind: "agent", ...of("u-jon", "jon") }),
  seat("ana-bot", { kind: "agent", ...of("u-ana", "ana") }),
];
const { members } = fold([], rosterOf(roster));
const room = (id: string, names: string[], more: object = {}) => [id, { id, name: "", createdBy: "jon", at: 1, members: names.map((name) => ({ name, pk: name })), ...more }] as const;
const rooms = [
  room("with-ana", ["jon", "jon-2", "ana"], { dm: true }),
  room("with-bo", ["jon", "bo"], { dm: true }),
  room("with-eve", ["jon", "eve"], { dm: true }),
  room("ana-and-cal", ["ana", "cal"], { dm: true }),
  room("jons-own", ["jon", "jon-2"], { self: true }),
  room("plans", ["jon", "cal", "bot"]),
  ["open", { id: "open", name: "open", createdBy: "jon", at: 1 }] as const,
];
const state = { members, rooms: new Map(rooms) as unknown as ChannelState["rooms"] };

const places = [undefined, "general", "open", "plans", "with-ana", "with-bo", "with-eve", "ana-and-cal", "jons-own", "not-known-yet"];
const lines: WakeSend[] = [
  {},
  { kind: "msg", to: ["ana"] },
  { kind: "ask", to: ["ana"] },
  { kind: "ask", to: ["bo-2", "cal", "bot"] },
  { kind: "ask", to: ["jon", "jon-2"] },
  { kind: "ask", to: ["eve", "*", "nobody"] },
  { kind: "ask" },
  { kind: "ask", esc: true, to: ["ana"] },
  { kind: "event", to: ["ana"] },
  { kind: "msg", ev: { op: "msg.edit" }, to: ["ana"] },
  { kind: "ask", to: ["bo", "cal"] },
  { kind: "ask", to: ["ana-old"] },
  { kind: "ask", to: ["eve"] },
  { kind: "ask", to: ["kit"] },
  { kind: "msg", to: ["bo"] },
  { kind: "ask", esc: true, to: ["bo"] },
  { kind: "ask", esc: true, to: ["eve", "ana-old"] },
  { kind: "ask", esc: true, to: ["kit"] },
  { kind: "ask", esc: true, to: ["bo"], step: { holds: ["T7"] } },
];
const cases = ["jon", "ana-2", "cal", "bot"].flatMap((me) =>
  places.flatMap((at) =>
    lines.map((line) => {
      const send = { ...line, ...(at === undefined ? {} : { room: at }) };
      return { me, send, want: wakeList(state, me, send) };
    }),
  ),
);

const part = (name: string, all: readonly unknown[]): string => ` "${name}": [\n  ${all.map((x) => JSON.stringify(x)).join(",\n  ")}\n ]`;
writeFileSync(join(import.meta.dir, "phone_wake.json"), `{\n${[part("members", [...members]), part("rooms", rooms), part("cases", cases)].join(",\n")}\n}\n`);
