import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { askLine } from "@kiwi/core/format.ts";
import { omit } from "@kiwi/core/omit.ts";
import { olderRules, type Message } from "@kiwi/core/protocol.ts";
import { prOfTask } from "@kiwi/core/prs.ts";
import { publicBase, publicBoard } from "@kiwi/core/public-base.ts";
import { askWords, fold, type ChannelState, type FoldBase, type Roster, type Spec } from "@kiwi/core/state.ts";
import { unpackAsks } from "@kiwi/core/state/asks.ts";
import { withTitleOnly } from "@kiwi/core/state/specs.ts";
import { unpackAuthors } from "@kiwi/core/state/authors.ts";
import saved39 from "../rust/kiwi-core/vectors/rules_39_bases.json";
import saved from "../rust/kiwi-core/vectors/rules_40.json";

interface Landing {
  seq: number;
  refused?: string;
  ask?: number;
  goal?: string;
}

interface Case {
  name: string;
  firstSaved: number;
  messages: Message[];
  lands: Landing[];
  prs?: [task: number, pr: number | null][];
  open?: [task: number, state: string, cancelled: boolean][];
  rooms?: [seq: number, room: string][];
  kept?: [spec: number, text: string][];
  titles?: [task: number, title: string, words: string | null][];
  texts?: (string | null)[];
}

interface Filtered {
  messages: Message[];
  base: FoldBase;
  board: FoldBase;
}

interface Board {
  open: { inside: number[]; outside: number[] };
  answered: { inside: number[][]; outside: number[][] };
  checks: number[];
  posters: string[];
}

interface Answers {
  firstSaved: number;
  inside: Message[];
  outside: Message[];
  then: Board;
  now: Board;
}

const { now, roster, cases, filtered, answers, sealed, noisy, copies, lists } = saved as unknown as {
  now: number;
  roster: Roster;
  cases: Case[];
  filtered: Filtered;
  answers: Answers;
  sealed: { inside: Message[]; outside: Message[]; refused: [number, string][] };
  noisy: { inside: Message[]; outside: Message[]; general: number[] };
  copies: { messages: Message[]; refused: [number, string][] };
  lists: [name: string, runs: unknown[], kept: boolean][];
};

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

describe.each(cases)("$name", ({ messages, lands, firstSaved, prs, open, rooms, kept, titles, texts }) => {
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
  const picked = (s: ChannelState) => (prs ?? []).map(([id]) => [id, prOfTask(s.github, s.branchPrefix, s.tasks.get(id)!)?.number ?? null]);
  const tasks = (s: ChannelState): [number, string, boolean][] => [...s.tasks.values()].map((t) => [t.id, t.state, !!t.cancelled]);
  const roomsOf = (s: ChannelState, after = 0) => (rooms ?? []).filter(([seq]) => seq > after).map(([seq]) => [seq, s.roomOf.get(seq) ?? "general"]);
  const titled = (s: ChannelState) =>
    (titles ?? []).map(([id]) => {
      const { title, ask } = s.tasks.get(id)!;
      return [id, title, (ask !== undefined && s.askHeads.get(ask)?.words) || null];
    });
  const written = (s: ChannelState) => texts && [s.charter?.text ?? null, s.hold?.note ?? null, s.rooms.get("room0001")?.name ?? null];
  const who = (s: ChannelState) => [...s.askHeads.values()].map(({ id, by, pk, onIssue, room, goal }) => ({ id, by, pk, onIssue, room, goal })).sort((a, b) => a.id - b.id);

  test("with the whole history, as recorded", () => {
    expect(landed(whole)).toEqual(lands);
    expect(picked(whole)).toEqual(prs ?? []);
    if (open) expect(tasks(whole)).toEqual(open);
    expect(roomsOf(whole)).toEqual(rooms ?? []);
    expect(titled(whole)).toEqual(titles ?? []);
    expect(written(whole)).toEqual(texts);
  });

  test("from a saved state, and from a state saved from it, at every cut", () => {
    const first = on(messages, null, firstSaved).base;
    if (kept) expect(first.specs!.map((sp) => [sp.ask, sp.text])).toEqual(kept);
    for (const { seq } of messages.filter((m) => m.seq >= firstSaved)) {
      const again = on(messages, on(messages, first, seq).base, seq).base;
      const { state } = on(messages, again);
      expect(landed(state, seq)).toEqual(lands.filter((l) => l.seq > seq));
      const asKept = [...whole.specs].map(([ask, sp]) => [ask, state.specs.get(ask)?.titleOnly ? withTitleOnly(sp as Spec) : sp]);
      expect([...state.specs]).toEqual(asKept as [number, Spec][]);
      expect(tasks(state)).toEqual(tasks(whole));
      expect(roomsOf(state, seq)).toEqual(roomsOf(whole, seq));
      expect(titled(state)).toEqual(titles ?? []);
      expect(written(state)).toEqual(texts);
      expect(who(state)).toEqual(who(whole));
      expect(picked(state)).toEqual(picked(whole));
    }
  });
});

test.each(cases.filter((c) => !c.prs))("the saved state has no words of a request nobody used: $name", ({ messages }) => {
  const { base } = on(messages, null, 11_500);
  const dropped = unpackAsks(base.olderAsks);
  expect(dropped.length).toBeGreaterThan(0);
  for (const { id } of dropped) expect(JSON.stringify([base.askHeads, base.olderAsks])).not.toContain(`words ${id}"`);
  const { state } = on(messages, base);
  expect(askWords(state, state.askHeads.get(dropped[0]!.id)!, "jow")).toBeNull();
});

test("a request of a name that is an agent's today is none", () => {
  const { base } = on(cases[0]!.messages, null, 11_500);
  const olderAsks = base.olderAsks!;
  const { state } = on([], { ...base, olderAsks: { ...olderAsks, names: olderAsks.names.with(1, "pk-rui general dev") } });
  expect([...state.askHeads.keys()]).toEqual([1, 4]);
});

describe("a name that was a person's when the state was saved and is an agent's today", () => {
  const asAgent = (name: string) =>
    roster.flatMap((m) =>
      m.name === name
        ? [
            { ...m, active: false },
            { ...m, kind: "agent" as const, pk: "pk-other", sponsor: undefined },
          ]
        : [m],
    );
  const common = { v: 1 as const, sigOk: true, ops: 37, body: "" };
  const at = (seq: number) => ({ id: `m${seq}`, seq, ts: now - 20_000_000 + seq * 1000, rts: now - 20_000_000 + seq * 1000 });
  const ev = (seq: number, from: string, e: object, more: object = {}) => ({ ...common, ...at(seq), from, pk: `pk-${from}`, kind: "event", ev: e, ...more }) as unknown as Message;
  const messages = [
    ev(1, "ana", { op: "task.add", title: "on its own" }),
    ev(2, "lead", { op: "task.add", title: "a part of it", from: 1 }),
    ev(3, "ana", { op: "task.add", title: "of an issue", issue: { repo: "o/r", number: 3 } }),
    { ...common, ...at(4), from: "ana", pk: "pk-ana", kind: "msg", body: "words" } as Message,
    ev(5, "lead", { op: "spec.set", ask: 4, text: "# Its spec" }),
    ev(6, "lead", { op: "task.add", title: "under the request" }, { re: [4] }),
    ev(7, "rui", { op: "task.add", title: "by a person, under the request" }, { re: [4] }),
  ];
  const mine = (s: ChannelState) => [[...s.askHeads.keys()], [...s.specs.keys()], [...s.tasks.values()].map((t) => [t.id, t.ask])];

  test("has the same requests as with the whole history", () => {
    const { base } = on(messages, null);
    const before = structuredClone(base);
    const today = asAgent("ana");
    const whole = mine(fold(messages, today, now));
    expect(whole).toEqual([
      [3, 7],
      [],
      [
        [1, undefined],
        [2, undefined],
        [3, 3],
        [6, undefined],
        [7, 7],
      ],
    ]);
    expect(mine(fold([], today, now, null, null, base))).toEqual(whole);
    expect(base).toEqual(before);
  });
});

test.each(cases)("a saved state is readable for the rules before: $name", ({ messages, firstSaved }) => {
  const wires: unknown[] = [];
  const save = (from: FoldBase | null, through: number): FoldBase => {
    const kept: { base?: FoldBase } = {};
    fold(
      messages.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through),
      roster,
      now,
      null,
      null,
      from,
      (b) => void (kept.base = b),
    );
    const wire = JSON.parse(JSON.stringify(toWire(kept.base!)));
    wires.push(wire, JSON.parse(JSON.stringify(toWire(publicBoard(kept.base!)))));
    return baseFromWire(wire)!;
  };
  save(save(save(null, firstSaved), Infinity), Infinity);
  for (const wire of wires as { askHeads: { words: unknown; at: unknown }[] }[]) for (const head of wire.askHeads) expect([typeof head.words, typeof head.at]).toEqual(["string", "number"]);
});

test("a request whose words are gone is saved with a mark of its own, and read without them", () => {
  const { base } = on(cases[0]!.messages, null, 11_500);
  const again = on(cases[0]!.messages, base).base;
  const wire = JSON.parse(JSON.stringify(toWire(again)));
  expect(wire.askHeads[0]).toEqual({ id: 1, by: "ana", pk: "pk-ana", words: "", at: 0, room: "general", lost: true });
  expect(baseFromWire(wire)!.askHeads![0]).toEqual({ id: 1, by: "ana", pk: "pk-ana", room: "general" });
});

describe.each(["authors", "askedBy", "olderAsks", "olderPlaces"] as const)("a saved state whose %s is", (field) => {
  const wire = JSON.parse(JSON.stringify(toWire(on(cases[3]!.messages, null, 11_500).base)));

  test.each(lists)("%s", (_, runs, kept) => {
    expect(baseFromWire({ ...wire, [field]: { names: ["pk-ana general ana"], runs } }) !== null).toBe(kept);
  });
});

test("an old request without its words says where they are", () => {
  const { state, base } = on(cases[0]!.messages, null, 11_500);
  const later = on([], base).state;
  const line = (s: ChannelState, me: string | undefined) => askLine(s, s.askHeads.get(1)!, me);
  expect(line(state, "dev")).toBe("#1 ana: “words 1”");
  expect(line(later, "dev")).toBe("#1 ana: an old request: `kiwi show 1`");
  expect(line(later, undefined)).toBe("#1 ana: (words not shown)");
});

describe("the state outsiders get", () => {
  const { messages, base, board } = filtered;
  const hidden = new Set(messages.filter((m) => m.room === "hutroom1" || m.ev?.op === "room.create").map((m) => m.seq));
  const letter = (m: Message): Message => {
    const sealed = { room: "hutroom1", n: 1, iv: "a", ct: "b" };
    const { id, seq, from, pk, sigOk, ts, rts, ops } = m as Message & { ops: number };
    const ev = m.ev?.op === "room.create" ? { op: "room.seal", id: "hutroom1", n: 1, keys: ["x"], meta: { iv: "a", ct: "b" } } : { op: "room.msg", ...sealed };
    return { v: 1, id, seq, from, pk, sigOk, ts, rts, ops, kind: "event", body: "", ev } as unknown as Message;
  };
  const whole = on(
    messages.map((m) => (hidden.has(m.seq) ? letter(m) : m)),
    null,
  );
  const given = publicBase({ messages: [], roster, now, from: base })!;
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

  test("is the recorded one", () => {
    expect(plain(publicBoard(base))).toEqual(plain(board));
  });

  test.each(["answered", "chatBy", "roomOf", "threadOf", "threadPeople", "reactions", "tasks", "leadAsks", "leadOwned", "checks"] as const)("has the same %s as with the whole history", (field) => {
    expect(plain(given[field] ?? null)).toEqual(plain(whole.base[field] ?? null));
  });

  test("has the same place for every message its own members have one for", () => {
    const placed = new Set(base.placeOf.map(([seq]) => seq));
    expect(given.placeOf).toEqual(whole.base.placeOf.filter(([seq]) => placed.has(seq)));
    expect(whole.base.placeOf.filter(([seq]) => !placed.has(seq)).map(([seq]) => seq)).toEqual([9019, 9021]);
  });

  test.each(["authors", "askedBy"] as const)("has the same %s as with the whole history", (field) => {
    expect(unpackAuthors(given[field])).toEqual(unpackAuthors(whole.base[field]));
  });

  test("has the same deletions as with the whole history", () => {
    expect(given.deleted.map(([seq]) => seq)).toEqual(whole.base.deleted.map(([seq]) => seq));
  });

  test("names no number outsiders don't have, in no refusal and no note", () => {
    expect(base.rejected.map(([seq]) => seq)).toEqual([9017, 9018, 9021]);
    expect(board.rejected.map(([seq]) => seq)).toEqual([9018]);
    expect(board.trust.filter(([seq]) => [9001, 9002, 9003, 9021].includes(seq))).toEqual([]);
    expect(board.trust.map(([seq]) => seq)).toEqual(expect.arrayContaining([9006, 9017, 9018]));
    expect(board.offDuty!.notes.map((n) => n.seq)).toEqual([9018]);
  });

  test("has the same requests, questions and specs", () => {
    const seqs = (b: FoldBase) => [b.asks.map((m) => m.seq), b.askHeads!.map((h) => h.id), unpackAsks(b.olderAsks).map((h) => h.id), b.specs!.map((s) => s.ask)];
    expect(seqs(given)).toEqual(seqs(whole.base));
  });
});

describe("a reply from inside a members-only room answers only what stands in that room", () => {
  const { inside, outside, firstSaved } = answers;
  const view = (s: ChannelState) => ({
    open: s.openAsks.map((m) => m.seq),
    answered: [...s.leadOwned].flatMap(([seq, o]) => (o.answer ? [[seq, o.answer.seq]] : [])),
    checks: [...s.checks.values()].flatMap((c) => (c.answers ?? []).map((a) => a.seq)),
    posters: s.tasks.get(5)!.posters ?? [],
  });
  const of = (b: Board, who: "inside" | "outside") => ({ ...b, open: b.open[who], answered: b.answered[who] });
  const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
  const seal = (base: FoldBase): FoldBase => ({ ...base, secret: ["hutroom1", "chatroom"].map((id) => [id, { n: 1, seals: [] }]) });

  test.each(["inside", "outside"] as const)("with the whole history, %s", (who) => {
    const messages = answers[who];
    expect(view(on(messages, null, firstSaved).state)).toEqual(of(answers.then, who));
    expect(view(on(messages, null).state)).toEqual(of(answers.now, who));
  });

  test.each(["inside", "outside"] as const)("from a saved state, and from a state saved from it, %s", (who) => {
    const messages = answers[who];
    const whole = on(messages, null);
    const now = view(whole.state);
    for (const { seq } of messages) {
      const { base } = on(messages, null, seq);
      for (const { seq: next } of messages.filter((m) => m.seq >= seq)) {
        const { state } = on(messages, on(messages, base, next).base);
        const { answered, ...rest } = view(state);
        expect([seq, next, { ...rest, answered: now.answered }]).toEqual([seq, next, now]);
        expect(now.answered).toEqual(expect.arrayContaining(answered));
        expect(answered).toContainEqual([3, 12_003]);
        expect([...state.tasks]).toEqual([...whole.state.tasks]);
      }
    }
  });

  test.each([5, 7, 11, 15, 18, 20, 22, 6000, 11_500, 12_002, 12_004, 12_006])("who is outside gets the same board from a member's state saved at #%i", (cut) => {
    const from = seal(on(inside, null, cut).base);
    const upTo = Math.max(cut, 12_003);
    const given = publicBase({ messages: outside.filter((m) => m.seq > cut && m.seq <= upTo), roster, now, from })!;
    const whole = publicBoard(on(outside, null, upTo).base);
    for (const field of ["asks", "answered", "leadAsks", "leadOwned", "checks"] as const) {
      const seqs = (b: FoldBase) => plain(field === "asks" ? b.asks.map((m) => m.seq) : (b[field] ?? null));
      expect([field, seqs(publicBoard(given))]).toEqual([field, seqs(whole)]);
    }
  });

  test("its task knows nothing of it", () => {
    const { touched, posters } = on(inside, null).state.tasks.get(5)!;
    expect(Object.keys(touched ?? {})).toEqual(Object.keys(on(outside, null).state.tasks.get(5)!.touched ?? {}));
    expect(posters).toEqual(["rui"]);
  });
});

describe("what is written in a sealed room changes nothing outside it", () => {
  const letters = new Set(sealed.inside.filter((m) => m.sealed).map((m) => m.seq));
  const told = (base: FoldBase) => {
    const b = publicBoard(base);
    const { tasks, checks, specs, asks, answered, askHeads, olderAsks, threadOf, threadPeople, reactions, reactSeqs, deleted, chatBy, authors, askedBy } = b;
    const counts = b.placesBefore!.filter(([place]) => place.kind !== "main");
    const placeOf = b.placeOf.filter(([seq]) => !letters.has(seq));
    return JSON.parse(JSON.stringify({ tasks, checks, specs, asks, answered, askHeads, olderAsks, threadOf, threadPeople, reactions, reactSeqs, deleted, chatBy, authors, askedBy, counts, placeOf }));
  };

  test("a reaction, an edit, a deletion or a check from inside that reaches out is refused", () => {
    const { state } = on(sealed.inside, null);
    expect([...state.rejected]).toEqual(sealed.refused);
    expect(state.reactions.get(4)).toBeUndefined();
    expect(state.edits.get(22)?.seq).toBe(12_001);
    expect(state.edits.get(4)?.seq).toBe(12_003);
    expect([...state.deleted.keys()]).toEqual([5]);
    expect(state.checks.get(3)).toMatchObject({ answer: { seq: 12_004, pass: true } });
  });

  test("members still see that a question inside holds the task", () => {
    const { state } = on(sealed.inside, null, 15);
    expect(state.openAsks.map((m) => [m.seq, m.holds])).toEqual([
      [3, [2]],
      [14, [2]],
    ]);
  });

  test("who is outside gets the same board, from the whole history and from a saved state", () => {
    for (const { seq } of sealed.inside) {
      const [inside, outside] = [on(sealed.inside, null, seq).base, on(sealed.outside, null, seq).base];
      expect([seq, told(inside)]).toEqual([seq, told(outside)]);
      for (const { seq: next } of sealed.inside.filter((m) => m.seq >= seq))
        expect([seq, next, told(on(sealed.inside, inside, next).base)]).toEqual([seq, next, told(on(sealed.outside, outside, next).base)]);
    }
  });
});

describe("what is refused in the open stays known outside, next to what is refused in a sealed room", () => {
  const letters = new Set(noisy.inside.filter((m) => m.sealed).map((m) => m.seq));
  const open = <T>(pairs: Iterable<[number, T]>) => [...pairs].filter(([seq]) => !letters.has(seq));
  const entries = (b: FoldBase) => {
    const { trust, rejected, threadPeople, threadOf, chatBy, roomOf, placeOf, authors, askedBy } = b;
    return {
      trust: open(trust),
      rejected: open(rejected),
      threadPeople,
      threadOf: open(threadOf),
      chatBy: open(chatBy),
      roomOf: open(roomOf),
      placeOf: open(placeOf),
      authors: open(unpackAuthors(authors) ?? []),
      askedBy: open(unpackAuthors(askedBy) ?? []),
    };
  };
  const check = (inside: FoldBase, outside: FoldBase, at: number[]) => {
    expect([at, entries(publicBoard(outside))]).toEqual([at, entries(outside)]);
    expect([at, entries(publicBoard(inside))]).toEqual([at, entries(outside)]);
  };

  test("from the whole history and from a saved state", () => {
    for (const { seq } of noisy.inside) {
      const [inside, outside] = [on(noisy.inside, null, seq).base, on(noisy.outside, null, seq).base];
      check(inside, outside, [seq]);
      for (const { seq: next } of noisy.inside.filter((m) => m.seq >= seq)) check(on(noisy.inside, inside, next).base, on(noisy.outside, outside, next).base, [seq, next]);
    }
  });

  test("an answer to a refused letter stands in general", () => {
    for (const list of [noisy.inside, noisy.outside]) {
      const { state } = on(list, null);
      expect(noisy.general.map((seq) => [seq, state.trust.get(seq), state.roomOf.get(seq)])).toEqual(noisy.general.map((seq) => [seq, "verified", "general"]));
    }
  });
});

test("members refuse what was sent in a sealed room when it is sent again in the open", () => {
  const letters = [4, 5, 6, 10];
  const check = ({ state, base }: ReturnType<typeof on>, at: number[]) => {
    const head = at.at(-1)!;
    expect([at, [...state.rejected]]).toEqual([at, copies.refused.filter(([seq]) => seq <= head && (at.length === 1 || seq > at[0]! - 5_000))]);
    expect([at, [...state.deleted.keys()]]).toEqual([at, []]);
    const named = publicBoard(base).rejected.filter(([seq, why]) => letters.includes(seq) || letters.some((n) => why.includes(`#${n},`)));
    expect([at, named]).toEqual([at, []]);
  };
  for (const { seq } of copies.messages) {
    const first = on(copies.messages, null, seq);
    check(first, [seq]);
    for (const { seq: next } of copies.messages.filter((m) => m.seq >= seq)) check(on(copies.messages, first.base, next), [seq, next]);
  }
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

describe("a task closed long ago and opened again (#3684)", () => {
  const day = 86_400_000;
  const T = now - 100 * day;
  const at = (seq: number, days: number, from: string, more: Partial<Message>): Message => {
    const ts = T + days * day + seq * 1000;
    return { v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ops: 37, kind: "event", body: "", ts, rts: ts, ...more };
  };
  const messages = [
    at(1, 0, "jow", { ev: { op: "branch.prefix.set", prefix: "T" } }),
    at(2, 0, "jow", { ev: { op: "task.add", title: "export", owner: "dev" } }),
    at(3, 0, "jow", { ev: { op: "github", items: [{ event: "pull_request", repo: "o/r", number: 7, branch: "T2-export", state: "closed", merged: true, at: T }] } }),
    at(4, 0, "jow", { ev: { op: "task.update", task: 2, state: "done", close: "done by hand" } }),
    at(5, 40, "dev", { kind: "msg", body: "much later" }),
    at(6, 40, "jow", { ev: { op: "task.update", task: 2, state: "doing" } }),
    at(7, 41, "dev", { kind: "msg", body: "and on" }),
  ];
  const shows = (s: ChannelState) => [s.tasks.get(2)?.state, prOfTask(s.github, s.branchPrefix, s.tasks.get(2)!)?.number];

  test("shows its pull request with the whole history and none from a state saved while it was closed", () => {
    expect(shows(on(messages, null).state)).toEqual(["doing", 7]);
    expect(shows(on(messages, on(messages, null, 5).base).state)).toEqual(["doing", undefined]);
    expect(shows(on(messages, on(messages, null, 4).base).state)).toEqual(["doing", 7]);
  });
});

test("a state saved by the rules before these is an older one", () => {
  const { base } = on(cases[0]!.messages, null);
  expect(olderRules(base)).toBe(false);
  expect(olderRules({ rules: 39 })).toBe(true);
});

test("a state the rules before saved keeps the requests an agent filed from issues, also when their tasks are deleted later", () => {
  const older = saved39 as unknown as { now: number; roster: Roster; cases: { messages: Message[]; base: unknown }[] };
  const { messages, base: wire } = older.cases[0]!;
  const base = baseFromWire(wire)!;
  expect([base.rules, base.askHeads!.some((h) => h.onIssue)]).toEqual([39, false]);
  const go = (from: FoldBase | null, through: number) => {
    const kept: { base?: FoldBase } = {};
    const part = messages.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through);
    const state = fold(part, older.roster, older.now, null, null, from, (b) => void (kept.base = b));
    return { state, base: baseFromWire(JSON.parse(JSON.stringify(toWire(kept.base!))))! };
  };
  const view = (s: ChannelState) => ({ heads: [...s.askHeads.values()].map(({ id, by, onIssue }) => [id, by, !!onIssue]), words: s.askHeads.get(2)?.words, specs: [...s.specs], tasks: [...s.tasks] });
  for (const { seq } of messages.filter((m) => m.seq >= base.n)) {
    const whole = view(go(null, seq).state);
    expect(whole.words).toBe("the first title");
    expect(whole.heads.filter(([, , onIssue]) => onIssue)).toEqual([
      [2, "dev", true],
      [5, "dev", true],
    ]);
    const on = go(base, seq);
    expect(view(on.state)).toEqual(whole);
    expect(view(go(on.base, seq).state)).toEqual(whole);
    expect(view(go(on.base, Infinity).state)).toEqual(view(go(null, Infinity).state));
  }
});
