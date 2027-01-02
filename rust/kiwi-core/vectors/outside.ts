import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { toWire } from "../../../packages/core/src/base-wire.ts";
import { FOLD_RULES, type Message } from "../../../packages/core/src/protocol.ts";
import { fold, type FoldBase, type Roster } from "../../../packages/core/src/state.ts";
import { packPlaces, unpackPlaces } from "../../../packages/core/src/state/places.ts";

const START = 1_760_000_000_000;
const now = START + 20_000_000;
const person = (name: string, handle = name) => ({ name, pk: `pk-${name}`, owner: name === "jow", at: 0, active: true, kind: "human", sponsor: { user: `u-${handle}`, name: handle, handle } });
const roster = [person("jow"), person("ana"), person("ana-2", "ana"), person("bo"), { name: "dev", pk: "pk-dev", owner: false, at: 0, active: true, kind: "agent" }] as unknown as Roster;
const seats = (...names: string[]) => names.map((name) => ({ name, pk: `pk-${name}` }));
const line = (seq: number, from: string, more: object) =>
  ({ v: 1, id: `m${seq}`, seq, pk: `pk-${from}`, sigOk: true, from, kind: "msg", body: `#${seq}`, ts: START + seq * 1000, rts: START + seq * 1000, ops: FOLD_RULES, ...more }) as unknown as Message;
const event = (seq: number, from: string, ev: object) => line(seq, from, { kind: "event", body: "", ev });

const messages = [
  line(1, "jow", {}),
  line(2, "ana", { re: [1] }),
  line(3, "jow", { to: ["ana"], dm: true }),
  event(10, "jow", { op: "room.create", id: "two", name: "", members: seats("jow", "ana"), dm: true }),
  event(11, "jow", { op: "room.create", id: "three", name: "three", members: seats("jow", "ana", "bo") }),
  line(12, "jow", { room: "two" }),
  line(13, "ana", { room: "two", re: [12] }),
  line(14, "jow", { re: [13] }),
  line(15, "jow", { room: "two", kind: "ask", to: ["ana"] }),
  event(16, "jow", { op: "msg.edit", seq: 12, body: "better" }),
  event(17, "ana", { op: "react", seq: 12, emoji: "👍" }),
  event(18, "ana", { op: "fact.set", key: "answering #15", value: "ana", ttl: 1_000_000 }),
  event(19, "jow", { op: "msg.delete", seq: 14 }),
  event(20, "jow", { op: "ask.close", ask: 15 }),
  line(21, "jow", { room: "three" }),
  event(22, "jow", { op: "react", seq: 21, emoji: "👍" }),
  line(23, "ana", { re: [3] }),
  line(24, "dev", { re: [1] }),
  event(25, "jow", { op: "msg.edit", seq: 1, body: "better" }),
  event(26, "jow", { op: "fact.set", key: "answering #1", value: "jow", ttl: 1_000_000 }),
  event(27, "ana", { op: "room.leave", id: "three" }),
  line(28, "dev", { room: "unheard" }),
  line(12_000, "dev", {}),
];

const kept: { base?: FoldBase } = {};
fold(messages, roster, now, null, null, null, (b) => void (kept.base = b));
const old = kept.base!;
const places = unpackPlaces(old.olderPlaces);
for (const seq of [1, 2, 3, 12, 23, 24, 25]) places.delete(seq);
const lost = { ...old, olderPlaces: packPlaces(places) };

const room = [10, 12, 13, 14, 15, 16, 17, 18, 19, 20];
const outside = { hidden: room, unsure: [28], facts: ["answering #15"], heard: [] };
const inside = { hidden: [], unsure: [], facts: [], heard: [] };
const cases = [
  ...[null, "old"].flatMap((base) => [...["jow", "ana", "ana-2"].map((me) => ({ base, me, ...inside })), ...["bo", "dev", null].map((me) => ({ base, me, ...outside }))]),
  ...["bo", "dev"].map((me) => ({ base: "lost", me, hidden: [10, 12, 13, 14, 15, 18, 19, 20], unsure: [16, 17, 23, 24, 25, 26, 28], facts: ["answering #15"], heard: me === "dev" ? [23] : [23, 24] })),
  { base: "lost", me: "ana", ...inside },
];

const part = (name: string, all: object[]): string => ` "${name}": [\n  ${all.map((x) => JSON.stringify(x)).join(",\n  ")}\n ]`;
const bases = ` "bases": {\n  "old": ${JSON.stringify(toWire(old))},\n  "lost": ${JSON.stringify(toWire(lost))}\n }`;
writeFileSync(
  join(import.meta.dir, "outside.json"),
  `{\n "now": ${now},\n${[part("roster", [...(roster as unknown as object[])]), part("messages", messages), bases, part("cases", cases)].join(",\n")}\n}\n`,
);
