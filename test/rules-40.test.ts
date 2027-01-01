import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { omit } from "@kiwi/core/omit.ts";
import { olderRules, type Message } from "@kiwi/core/protocol.ts";
import { publicBase } from "@kiwi/core/public-base.ts";
import { askWords, fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { unpackAsks } from "@kiwi/core/state/asks.ts";
import saved from "../rust/kiwi-core/vectors/rules_40.json";

interface Landing {
  seq: number;
  refused?: string;
  ask?: number;
  goal?: string;
}

const { now, roster, cases } = saved as unknown as { now: number; roster: Roster; cases: { name: string; messages: Message[]; lands: Landing[] }[] };

function on(messages: readonly Message[], from: FoldBase | null, through = Infinity): { state: ChannelState; base: FoldBase } {
  const kept: { base?: FoldBase } = {};
  const part = messages.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through);
  const state = fold(part, roster, now, null, null, from, (b) => void (kept.base = b));
  return { state, base: baseFromWire(JSON.parse(JSON.stringify(toWire(kept.base!))))! };
}

function landing(s: ChannelState, m: Message): Landing {
  const refused = s.rejected.get(m.seq);
  if (refused !== undefined) return { seq: m.seq, refused };
  const ask = m.ev?.op === "ask.name" ? (m.ev.name === null ? undefined : m.ev.ask) : s.tasks.get(m.seq)?.ask;
  const goal = m.ev?.op === "ask.name" && ask !== undefined ? s.askHeads.get(ask)?.goal : undefined;
  return { seq: m.seq, ...(ask !== undefined ? { ask } : {}), ...(goal !== undefined ? { goal } : {}) };
}

describe.each(cases)("$name", ({ messages, lands }) => {
  const landed = (s: ChannelState, after = 0) =>
    lands
      .filter((l) => l.seq > after)
      .map((l) =>
        landing(
          s,
          messages.find((m) => m.seq === l.seq)!,
        ),
      );
  const whole = on(messages, null).state;
  const who = (s: ChannelState) => [...s.askHeads.values()].map(({ id, by, pk, room, goal }) => ({ id, by, pk, room, goal })).sort((a, b) => a.id - b.id);

  test("with the whole history, as recorded", () => {
    expect(landed(whole)).toEqual(lands);
  });

  test("from a saved state, and from a state saved from it, at every cut", () => {
    const first = on(messages, null, 11_500).base;
    for (const { seq } of messages.filter((m) => m.seq >= 11_500)) {
      const { state } = on(messages, on(messages, first, seq).base);
      expect(landed(state, seq)).toEqual(lands.filter((l) => l.seq > seq));
      expect([...state.specs]).toEqual([...whole.specs]);
      expect(who(state)).toEqual(who(whole));
    }
  });

  test("the saved state has no words of a request nobody used", () => {
    const { base } = on(messages, null, 11_500);
    const dropped = unpackAsks(base.olderAsks);
    expect(dropped.length).toBeGreaterThan(0);
    for (const { id } of dropped) expect(JSON.stringify([base.askHeads, base.olderAsks])).not.toContain(`words ${id}"`);
    const { state } = on(messages, base);
    expect(askWords(state, state.askHeads.get(dropped[0]!.id)!, "jow")).toBeNull();
  });
});

describe("a request in a members-only room", () => {
  const common = { v: 1 as const, sigOk: true, ops: 37 };
  const at = (seq: number) => ({ id: `m${seq}`, seq, ts: now - 20_000_000 + seq * 1000, rts: now - 20_000_000 + seq * 1000 });
  const said = (seq: number, from: string, more: Partial<Message> = {}): Message => ({ ...common, ...at(seq), from, pk: `pk-${from}`, kind: "msg", body: `words ${seq}`, ...more });
  const members = ["jow", "ana"].map((name) => ({ name, pk: `pk-${name}` }));
  const inside = [
    said(1, "jow", { kind: "event", body: "", ev: { op: "room.create", id: "hutroom1", name: "hut", members } }),
    said(2, "ana", { room: "hutroom1" }),
    said(3, "ana"),
    said(6000, "dev"),
    said(11_500, "dev"),
    said(12_001, "lead", { kind: "event", body: "", ev: { op: "spec.set", ask: 2, text: "- [ ] inside" } }),
    said(12_002, "lead", { kind: "event", body: "", ev: { op: "spec.set", ask: 3, text: "- [ ] outside" } }),
    said(12_003, "jow", { kind: "event", body: "", re: [2], ev: { op: "task.add", title: "under it" } }),
    said(12_004, "jow", { kind: "event", body: "", ev: { op: "ask.name", ask: 2, name: "a goal" } }),
  ];
  const outside = inside.filter((m) => m.seq > 2);
  const seal = (base: FoldBase): FoldBase => ({ ...base, secret: [["hutroom1", { n: 1, seals: [] }]] });
  const mine = (s: ChannelState) => [s.askHeads.has(2), [...s.specs.keys()], s.tasks.get(12_003)?.ask, [...s.rejected]];
  const whole = mine(on(outside, null).state);

  test("is unknown outside, with the whole history", () => {
    expect(whole).toEqual([
      false,
      [3],
      12_003,
      [
        [12_001, "#2 isn't a person's message that a spec is written for"],
        [12_004, "#2 isn't a person's message that tasks are filed under"],
      ],
    ]);
  });

  test.each([
    ["recent", 3],
    ["old already", 11_500],
  ])("that was %s in the state it is published from: the public state doesn't name it, and outside all goes as with the whole history", (_, cut) => {
    const own = seal(on(inside, null, cut).base);
    const given = publicBase({ messages: outside.filter((m) => m.seq > cut && m.seq <= 11_500), roster, now, from: own })!;
    expect(unpackAsks(given.olderAsks).map((h) => h.id)).toEqual([3]);
    expect(JSON.stringify(given.olderAsks)).not.toContain("hutroom1");
    expect(mine(on(outside, given).state)).toEqual(whole);
  });

  test.each([
    ["recent", 3],
    ["old already", 11_500],
  ])("that was %s isn't taken for a spec while the public state is made", (_, cut) => {
    const own = seal(on(inside, null, cut).base);
    const given = publicBase({ messages: outside.filter((m) => m.seq > cut), roster, now, from: own })!;
    expect(given.specs?.map((s) => s.ask)).toEqual([3]);
    expect(given.rejected.map(([seq]) => seq)).toEqual([12_001, 12_004]);
  });

  test("whose room isn't known is left out of the public state too", () => {
    const own = on(outside, null, 3).base;
    const from = seal({ ...own, askHeads: own.askHeads!.map((h) => omit(h, "room")), roomOf: [], roomUnknown: [3] });
    const given = publicBase({ messages: outside.filter((m) => m.seq > 3 && m.seq <= 11_500), roster, now, from })!;
    expect(given.olderAsks).toBeUndefined();
    expect(olderRules(given)).toBe(true);
  });

  test("is still there for who is in the room", () => {
    const { state } = on(inside, on(inside, null, 11_500).base);
    expect(mine(state)).toEqual(mine(on(inside, null).state));
    expect(state.askHeads.get(2)).toEqual({ id: 2, by: "ana", pk: "pk-ana", room: "hutroom1", goal: "a goal", goalBy: "jow" });
  });
});

test("a state saved by the rules before these is an older one", () => {
  const { base } = on(cases[0]!.messages, null);
  expect(olderRules(base)).toBe(false);
  expect(olderRules({ rules: 39 })).toBe(true);
});
