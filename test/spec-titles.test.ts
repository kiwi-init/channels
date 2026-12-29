import { describe, expect, test } from "bun:test";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { reentryText } from "@kiwi/core/reentry.ts";
import { formatSpecs, planningText } from "@kiwi/core/spec-lines.ts";
import { formatStatus } from "@kiwi/core/format.ts";
import { findRoom, fold, noRoom, specTitle, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";

const START = 1_800_000_000_000;
const REQUEST = "Rename the export button";
const ROOM = "r-side";
const FAR = 9_000;
const people = ["jow", "atlas", "win"];
const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
  { name: "atlas", pk: "pk-atlas", owner: false, at: 0, active: true, kind: "agent" },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent" },
];

const wire = (seq: number, from: string, more: Partial<Message>): Message => ({
  v: 1,
  id: `m${seq}`,
  seq,
  from,
  pk: `pk-${from}`,
  sigOk: true,
  ts: START + seq,
  rts: START + seq,
  kind: "msg",
  body: "",
  ...more,
});
const ev = (seq: number, from: string, op: Event, more: Partial<Message> = {}): Message => wire(seq, from, { kind: "event", ev: op, ...more });
const seal = (seq: number, n: number, more: Partial<Message>): Message => ev(seq, "jow", { op: "room.seal", id: ROOM, n, keys: [], meta: { iv: "", ct: "" } }, more);

const inside = { room: ROOM, sealed: { room: ROOM, n: 1 } };
const opened = seal(1, 1, { opened: { name: "side", members: people.map((name) => ({ name, pk: `pk-${name}` })) } });
const asked = (text: string): Message[] => [
  opened,
  wire(2, "jow", { body: REQUEST, ...inside }),
  ev(3, "atlas", { op: "spec.set", ask: 2, text }),
  wire(4, "win", { body: "which one?", re: [2] }),
  ev(5, "jow", { op: "ask.name", ask: 2, name: REQUEST }),
];
const removed = (seq: number): Message => seal(seq, 2, { proven: true });
const approved = (seq: number): Message => ev(seq, "jow", { op: "spec.approve", ask: 2, v: 3 });

function trimmed(log: Message[]): FoldBase {
  const kept: { base?: FoldBase } = {};
  fold([...log, wire(FAR, "win", { body: "hello" })], roster, START + FAR, null, null, null, (b) => void (kept.base = b));
  if (!kept.base) throw new Error("the fold kept no base");
  expect(kept.base.roomOf.map(([seq]) => seq)).not.toContain(2);
  return kept.base;
}

const spec = (state: ChannelState) => {
  const found = state.specs.get(2);
  if (!found) throw new Error("no spec for #2");
  return found;
};

const status = (state: ChannelState): string => formatStatus({ alias: "dev", check: "ok", me: "atlas", state, online: new Map(), unread: 0, now: START + FAR });

const printed = (state: ChannelState): string[] => [
  specTitle(spec(state)),
  formatSpecs(state, true),
  planningText(state, spec(state)),
  reentryText(state, "atlas", START + FAR) ?? "",
  [...state.rooms.values()].map((r) => r.name).join("\n"),
];

describe("a spec goes by its own heading, or by its number", () => {
  const PLAIN = "- [ ] it is renamed";
  const HEADED = `# Button names\n\n${PLAIN}`;

  const views: [string, (text: string) => ChannelState][] = [
    ["while everyone is in the room", (text) => fold([...asked(text), approved(6)], roster, START + 10)],
    ["after someone left the room", (text) => fold([...asked(text), removed(6), approved(7)], roster, START + 10)],
    ["after someone left the room and the log was trimmed", (text) => fold([removed(FAR + 1), approved(FAR + 2)], roster, START + FAR + 10, null, null, trimmed(asked(text)))],
  ];

  test.each(views)("%s", (_, view) => {
    const plain = view(PLAIN);
    expect(specTitle(spec(plain))).toBe("#2");
    expect(printed(plain).join("\n")).not.toContain(REQUEST);
    expect(printed(plain).join("\n")).not.toContain("rename-the-export-button");
    expect(formatSpecs(plain)).toMatch(/^#2( \(#spec-2\))? · /);
    expect(status(plain)).toMatch(/^ *#2( \(#spec-2\))? · /m);
    expect(planningText(plain, spec(plain))).toStartWith("Spec #2 is approved");
    expect(reentryText(plain, "atlas", START + FAR)).toContain("#2's spec: a message about it waits");

    const headed = view(HEADED);
    expect(specTitle(spec(headed))).toBe("Button names");
    expect(formatSpecs(headed)).toStartWith("#2 Button names");
    expect(status(headed)).toMatch(/^ *#2 Button names/m);
    expect(planningText(headed, spec(headed))).toStartWith("Spec #2 “Button names” is approved");
    expect(reentryText(headed, "atlas", START + FAR)).toContain("#2's spec “Button names”: a message about it waits");
  });

  test("a request in #general names the spec's room by its number too", () => {
    const state = fold([wire(1, "jow", { body: REQUEST }), ev(2, "atlas", { op: "spec.set", ask: 1, text: PLAIN }), ev(3, "jow", { op: "spec.approve", ask: 1, v: 2 })], roster, START + 10);
    expect(state.rooms.get("spec:1")?.name).toBe("spec-1");
  });
});

interface OldBases {
  roster: Roster;
  now: number;
  cases: { name: string; messages: Message[]; base: FoldBase; finds: Record<string, string>; none: Record<string, string> }[];
}

const { roster: oldRoster, now, cases }: OldBases = await Bun.file(new URL("../rust/kiwi-core/vectors/spec_rooms_old_base.json", import.meta.url)).json();

describe("a spec's room goes by the spec's number, and no name leads to it", () => {
  for (const c of cases)
    for (const [how, state] of [
      ["the whole log", () => fold(c.messages, oldRoster, now)],
      ["a base an older version saved", () => fold([], oldRoster, now, null, null, c.base)],
    ] as const)
      test(`${c.name}, from ${how}`, () => {
        const s = state();
        for (const r of s.rooms.values()) if (r.spec !== undefined) expect(r.name).toBe(`spec-${r.spec}`);
        for (const [typed, id] of Object.entries(c.finds)) expect(findRoom(s, typed)?.id).toBe(id);
        for (const [typed, said] of Object.entries(c.none)) {
          expect(findRoom(s, typed)).toBeNull();
          expect(noRoom(s, typed)).toBe(said);
        }
      });
});
