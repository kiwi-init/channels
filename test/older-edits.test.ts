import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { omit } from "@kiwi/core/omit.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { publicBase, publicBoard, withoutPlaces } from "@kiwi/core/public-base.ts";
import { fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { folded } from "@kiwi/core/state/fold-on.ts";
import { formatMessage } from "@kiwi/core/format.ts";
import { editsAmong, MISSED_EDIT, missedEdits, olderEditsIn, packEdits, withEdits } from "@kiwi/core/state/older-edits.ts";
import saved from "../rust/kiwi-core/vectors/rules_40.json" with { type: "json" };

type Pairs = [line: number, edit: number][];
interface Late {
  inside: Message[];
  outside: Message[];
  refused: number[];
  edits: Pairs;
  hidden: number[];
  packed: { inside: number[]; outside: number[] };
  lists: [name: string, packed: unknown, kept: boolean, read: Pairs | null][];
}

const { now, roster, late } = saved as unknown as { now: number; roster: Roster; late: Late };
const { inside, outside, refused, edits, hidden, packed, lists } = late;
const open = (pairs: Pairs): Pairs => pairs.filter(([line]) => !hidden.includes(line));
const cuts = inside.map((m) => m.seq);

const wired = (base: FoldBase): FoldBase => baseFromWire(JSON.parse(JSON.stringify(toWire(base))))!;
function on(messages: readonly Message[], from: FoldBase | null, through = Infinity): { state: ChannelState; base: FoldBase } {
  const kept: { base?: FoldBase } = {};
  const part = messages.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through);
  const state = fold(part, roster, now, null, null, from, (b) => void (kept.base = b));
  return { state, base: wired(kept.base!) };
}
const all = (s: ChannelState): Pairs => [...s.olderEdits, ...[...s.edits].map(([line, { seq }]): [number, number] => [line, seq])].sort(([a], [b]) => a - b);
const body = (seq: number): string => (inside.find((m) => m.seq === seq)!.ev as { body: string }).body;

describe("which edits were accepted stays known for old messages", () => {
  test("from the whole history, and three saves deep", () => {
    const whole = on(inside, null);
    expect([...whole.state.rejected.keys()]).toEqual(refused);
    expect(all(whole.state)).toEqual(edits);
    expect(whole.base.olderEdits).toEqual(packed.inside);
    for (const a of cuts) {
      const first = on(inside, null, a).base;
      for (const b of cuts.filter((seq) => seq >= a)) {
        const second = on(inside, first, b).base;
        for (const c of cuts.filter((seq) => seq >= b && seq > 19)) {
          const third = on(inside, second, c).base;
          const last = on(inside, third);
          expect(all(last.state)).toEqual(edits);
          expect(last.base.olderEdits).toEqual(packed.inside);
        }
      }
    }
  }, 30_000);

  test("message by message", () => {
    for (const from of [null, on(inside, null, 11_500).base]) {
      const rest = inside.filter((m) => m.seq > (from?.n ?? 0));
      for (const { seq } of rest) {
        const stepped = folded(
          rest.filter((m) => m.seq <= seq),
          roster,
          now,
          null,
          null,
          from,
        );
        const before = all(stepped.state);
        const after = stepped.next(
          rest.filter((m) => m.seq > seq),
          now,
        );
        if (after) expect(all(after)).toEqual(edits);
        expect(all(stepped.state)).toEqual(after ? edits : before);
      }
    }
  });

  test("the words come from the edit's own row, and only from the accepted one", () => {
    const state = on([], on(inside, null).base).state;
    const words = new Map([...editsAmong(state, inside)].map(([line, edit]) => [line, [edit.seq, edit.body]]));
    expect(words).toEqual(new Map(edits.map(([line, edit]) => [line, [edit, body(edit)]])));
    expect(editsAmong(state, []).size).toBe(0);
    const unsigned = inside.map((m) => (m.seq === 11 ? { ...m, sigOk: false } : m));
    expect(editsAmong(state, unsigned).has(2)).toBe(false);
  });

  test("a saved state that never knew the old edits goes on saying so", () => {
    const first = omit(on(inside, null, 11_500).base, "olderEdits");
    const next = on(inside, first);
    expect(olderEditsIn(next.base)).toBeNull();
    expect(olderEditsIn(on(inside, null, 1).base)).toEqual(new Map());
    expect(all(next.state)).toEqual([
      [6, 11_501],
      [7, 11_502],
    ]);
  });
});

test("an edit counts only from who wrote the line, whatever the saved state says", () => {
  const mine = { user: "u1", name: "Maya" };
  const seats: Roster = [
    { name: "maya", pk: "pk-maya", owner: false, at: 0, active: true, kind: "human", sponsor: mine },
    { name: "maya-2", pk: "pk-maya-2", owner: false, at: 0, active: true, kind: "human", sponsor: mine },
    { name: "ana", pk: "pk-ana", owner: true, at: 0, active: true, kind: "human" },
    { name: "otter", pk: "pk-otter", owner: false, at: 0, active: true, kind: "agent", sponsor: mine },
  ];
  const state = { ...fold([], seats, now), olderEdits: new Map([[1, 9]]) };
  const row = (seq: number, from: string, more: object) => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "msg", body: "first", ts: seq, ...more }) as Message;
  const shown = (by: string) => editsAmong(state, [row(1, "maya", {}), row(9, by, { kind: "event", body: "", ev: { op: "msg.edit", seq: 1, body: "new" } })]).get(1)?.body;
  expect(["maya", "maya-2", "ana", "otter", "nobody"].map(shown)).toEqual(["new", "new", undefined, undefined, undefined]);
  expect(editsAmong(state, [row(9, "maya", { kind: "event", body: "", ev: { op: "msg.edit", seq: 1, body: "new" } })]).size).toBe(0);
});

describe("who isn't in a members-only room", () => {
  test("learns nothing of an edit there, not even its number", () => {
    for (const a of cuts) {
      const mine = on(inside, null, a).base;
      const theirs = on(outside, null, a).base;
      expect(publicBoard(mine).olderEdits).toEqual(theirs.olderEdits!);
      for (const b of cuts.filter((seq) => seq >= a)) {
        const mineNext = on(inside, mine, b).base;
        const theirsNext = on(outside, theirs, b).base;
        expect(publicBoard(mineNext).olderEdits).toEqual(theirsNext.olderEdits!);
        expect(publicBoard(theirsNext).olderEdits).toEqual(theirsNext.olderEdits!);
      }
    }
    const last = on(inside, null).base;
    expect(publicBoard(last).olderEdits).toEqual(packed.outside);
    expect(all(on(outside, null).state)).toEqual(open(edits));
  });

  test("the state saved for everybody has none of them either", () => {
    for (const a of cuts) {
      const from = on(inside, null, a).base;
      for (const given of [null, from]) {
        const base = publicBase({ messages: inside.filter((m) => m.seq > (given?.n ?? 0)), roster, now, from: given })!;
        const told = olderEditsIn(base);
        for (const [line] of told ?? []) expect(hidden).not.toContain(line);
        if (!given) expect(packEdits(told!)).toEqual(packed.outside);
      }
    }
  });
});

test("a saved state that gives up its old places gives up the old edits with them", () => {
  const smaller = wired(withoutPlaces(on(inside, null).base));
  expect(smaller.olderPlaces).toBeUndefined();
  expect(olderEditsIn(smaller)).toBeNull();
});

describe("a list in a saved state", () => {
  const { base } = on(inside, null);

  test.each(lists)("%s", (_, olderEdits, kept, read) => {
    const back = baseFromWire({ ...(toWire(base) as object), olderEdits });
    expect(back !== null).toBe(kept);
    if (back) expect(olderEditsIn(back)).toEqual(read && new Map(read));
  });
});

describe("a printed line says what stands now", () => {
  const ana = { name: "ana", pk: "pk-ana", owner: true, at: 1, active: true, kind: "human" as const };
  const line = { v: 1, id: "m1", seq: 1, from: "ana", pk: "pk-ana", sigOk: true, kind: "msg", body: "first words", ts: 1, rts: 1 } as Message;
  const edit = { ...line, id: "m9", seq: 9, kind: "event", body: "", ev: { op: "msg.edit", seq: 1, body: "new words" } } as Message;
  const state: ChannelState = { ...fold([], [ana], now), olderEdits: new Map([[1, 9]]) };
  const print = (s: ChannelState) => formatMessage(line, undefined, s);

  test("with the edit that was read, and it says so when the edit can't be", () => {
    expect(print(withEdits(state, [line, edit]))).toEndWith(": new words (edited)");
    expect(print(withEdits(state, [line]))).toEndWith(`: first words (${MISSED_EDIT})`);
    expect(print(withEdits(state, [line, { ...edit, from: "somebody" }]))).toEndWith(`: first words (${MISSED_EDIT})`);
    expect(print({ ...state, olderEdits: new Map() })).toEndWith(": first words");
    expect(print({ ...state, deleted: new Map([[1, 10]]) })).toEndWith(": [deleted]");
  });

  test("only an edit the state doesn't hold is asked for, once", () => {
    expect(missedEdits(state, [1, 1, 2])).toEqual([9]);
    expect(missedEdits(withEdits(state, [line, edit]), [1])).toEqual([]);
    expect(missedEdits({ ...state, deleted: new Map([[1, 10]]) }, [1])).toEqual([]);
  });
});
