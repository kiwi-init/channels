import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import type { Message, SpecVerdict } from "@kiwi/core/protocol.ts";
import { doneWhen, fold, tickDoneWhen, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { omit } from "@kiwi/core/omit.ts";
import saved from "../rust/kiwi-core/vectors/rules_39.json";

interface Case {
  name: string;
  roster: Roster;
  messages: Message[];
  refused: number[];
  lead: string | null;
  left?: Record<string, number>;
  personaBefore?: Record<string, { seq: number; persona: Roster[number]["persona"] | null }>;
  approved?: string;
  open?: number[];
  asked?: number[];
  verdict?: SpecVerdict | null;
  boxes?: [string, boolean][];
  stands?: [seq: number, room: string, place: string, root: number][];
}
const { now, cases } = saved as unknown as { now: number; cases: Case[] };
const START = now - 100_000;

const rosterAt = (c: Case, seq: number): Roster =>
  c.roster
    .filter((r) => r.at <= START + seq * 1000)
    .map((r) => {
      const left = c.left?.[r.pk];
      const before = c.personaBefore?.[r.pk];
      return { ...r, active: left === undefined ? r.active : left > seq, ...(before && before.seq > seq ? { persona: before.persona ?? undefined } : {}) };
    });

const refusedIn = (s: ChannelState) => [...s.rejected.keys()].sort((a, b) => a - b);

function baseAt(c: Case, seq: number): FoldBase {
  const kept: FoldBase[] = [];
  const first = c.messages.filter((m) => m.seq <= seq);
  fold(first, rosterAt(c, seq), now, null, null, null, (b) => void kept.push(b));
  return baseFromWire(JSON.parse(JSON.stringify(toWire(kept[0]!))))!;
}

const checked = (c: Case, s: ChannelState) => {
  expect({ refused: refusedIn(s), lead: s.lead }).toEqual({ refused: c.refused, lead: c.lead });
  if (c.approved) expect(s.specs.get(1)?.approved?.by).toBe(c.approved);
  if (c.open) expect(s.openAsks.map((m) => m.seq)).toEqual(c.open);
  if (c.asked) expect(s.checkpointAsks.map((a) => a.seq)).toEqual(c.asked);
  if (c.verdict !== undefined) expect(s.specs.get(1)?.result?.verdict ?? null).toBe(c.verdict);
  if (c.stands) expect(c.stands.map(([seq]) => [seq, s.roomOf.get(seq), s.placeOf.get(seq)?.kind, s.threadOf.get(seq)])).toEqual(c.stands);
  if (c.boxes) expect(doneWhen(s.specs.get(1)?.text ?? "").map((b): [string, boolean] => [b.text, b.done])).toEqual(c.boxes);
};

describe("a post, a handover and a decision are judged by who was what when they were sent (#3798)", () => {
  test.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    checked(c, fold(c.messages, c.roster, now));
    for (const { seq } of c.messages) {
      const then = fold(
        c.messages.filter((m) => m.seq <= seq),
        rosterAt(c, seq),
        now,
      );
      expect({ seq, refused: refusedIn(then) }).toEqual({ seq, refused: c.refused.filter((r) => r <= seq) });
      const rest = c.messages.filter((m) => m.seq > seq);
      checked(c, fold(rest, c.roster, now, null, null, baseAt(c, seq)));
    }
  });
});

describe("a decision about a spec counts for the words it was made about (#3751)", () => {
  test("a spec from a state saved before the rules knew it counts as it did", () => {
    const c = cases.find((x) => x.name === "accepted, and the words changed meanwhile")!;
    const base = baseAt(c, 4);
    const older = { ...base, rules: 38, specs: base.specs?.map((spec) => omit(spec, "wordsAt")) };
    const s = fold(
      c.messages.filter((m) => m.seq > 4),
      c.roster,
      now,
      null,
      null,
      older,
    );
    expect([refusedIn(s), s.specs.get(1)?.result?.verdict]).toEqual([[], "accepted"]);
  });
});

test("a tick keeps the line end of its line", () => {
  expect(tickDoneWhen("- [ ] green\r\n- [ ] dry\r\n", "green", true)).toEqual({ text: "- [x] green\r\n- [ ] dry\r\n" });
  expect(tickDoneWhen("- [ ]\r\n- [ ] dry\n- [x] gate\r", "gate", false)).toEqual({ text: "- [ ]\r\n- [ ] dry\n- [ ] gate\r" });
});
