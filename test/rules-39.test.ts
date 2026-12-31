import { folded, type Folded } from "@kiwi/core/state/fold-on.ts";
import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { olderRules, type Message, type SpecVerdict } from "@kiwi/core/protocol.ts";
import { doneWhen, fold, tickDoneWhen, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import saved38 from "../rust/kiwi-core/vectors/rules_38_bases.json";
import saved from "../rust/kiwi-core/vectors/rules_39.json";

interface Case {
  name: string;
  roster: Roster;
  messages: Message[];
  refused: number[];
  lead: string | null;
  left?: Record<string, number>;
  joined?: Record<string, number>;
  personaBefore?: Record<string, { seq: number; persona: Roster[number]["persona"] | null }>;
  decidedBefore?: Record<string, { seq: number; on: boolean }>;
  home?: string | null;
  approved?: string;
  open?: number[];
  asked?: number[];
  checks?: [seq: number, choice: string | null, by: string | null][];
  verdict?: SpecVerdict | null;
  boxes?: [string, boolean][];
  stands?: [seq: number, room: string, place: string, root: number][];
}
const { now, cases } = saved as unknown as { now: number; cases: Case[] };
const START = now - 100_000;

const rosterAt = (c: Case, seq: number): Roster =>
  c.roster
    .map((r) => ({ ...r, at: c.joined?.[r.pk] ?? r.at }))
    .filter((r) => r.at <= START + seq * 1000)
    .map((r) => {
      const left = c.left?.[r.pk];
      const before = c.personaBefore?.[r.pk];
      const decided = c.decidedBefore?.[r.pk];
      return {
        ...r,
        active: left === undefined ? r.active : left > seq,
        ...(before && before.seq > seq ? { persona: before.persona ?? undefined } : {}),
        ...(decided && decided.seq > seq ? { answersDecisions: decided.on } : {}),
      };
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
  if (c.home !== undefined) expect(s.homeLead).toBe(c.home);
  if (c.approved) expect(s.specs.get(1)?.approved?.by).toBe(c.approved);
  if (c.open) expect(s.openAsks.map((m) => m.seq)).toEqual(c.open);
  if (c.asked) expect(s.checkpointAsks.map((a) => a.seq)).toEqual(c.asked);
  if (c.checks) expect([...s.checks.values()].map((x) => [x.seq, x.answer?.choice ?? null, x.answer?.by ?? null])).toEqual(c.checks);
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

describe("one state that goes on line by line, with the members' list of that moment, says the same", () => {
  let went = 0;
  test.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    let open: Folded | null = null;
    let people: Roster = [];
    for (const [i, m] of c.messages.entries()) {
      const held = c.messages.slice(0, i + 1);
      const here = i === c.messages.length - 1 ? c.roster : rosterAt(c, m.seq);
      const same = Bun.deepEquals(here, people);
      people = same ? people : here;
      if (open && same && open.next([m], now)) went++;
      else open = folded(held, people, now, null, null, null, true);
      const fresh = fold(held, people, now);
      expect({ seq: m.seq, refused: refusedIn(open.state), lead: open.state.lead, duty: open.state.duty, dutySeq: open.state.dutySeq }).toEqual({
        seq: m.seq,
        refused: c.refused.filter((r) => r <= m.seq),
        lead: fresh.lead,
        duty: fresh.duty,
        dutySeq: fresh.dutySeq,
      });
      expect(open.misses).toEqual([]);
    }
    if (open) checked(c, open.state);
  });
  test("and it really goes on", () => {
    expect(went).toBeGreaterThan(60);
  });
});

describe("a state that the rules 38 core saved goes on under rules 39", () => {
  const older = saved38 as unknown as { now: number; cases: { name: string; roster: Roster; messages: Message[]; base: FoldBase }[] };
  const goesOn = (name: string) => {
    const { roster, messages, base } = older.cases.find((c) => c.name === name)!;
    const next: FoldBase[] = [];
    const rest = messages.filter((m) => m.seq > base.n);
    const on = fold(rest, roster, older.now, null, null, structuredClone(base), (b) => void next.push(b));
    return { on, whole: fold(messages, roster, older.now), next: next[0]! };
  };

  test("the duty stays with the key that had it, also when a second key has its name", () => {
    const { on, whole, next } = goesOn("saved while the first of two with one name was on duty");
    expect(refusedIn(whole)).toEqual([5, 9, 12]);
    expect(refusedIn(on)).toEqual([5, 9, 12]);
    expect([on.lead, on.duty, on.dutySeq]).toEqual([whole.lead, whole.duty, 10]);
    expect(on.duty?.pk).toBe("pk-win2");
    expect([next.rules, olderRules(next)]).toEqual([38, true]);
  });

  test("the second key on duty hands over, and what 38 decided before stays until the log is read again", () => {
    const { on, whole } = goesOn("saved after both had written, the second on duty");
    expect(refusedIn(whole)).toEqual([5, 9, 12]);
    expect(refusedIn(on)).toEqual([4, 9, 12]);
    expect([on.lead, on.dutySeq]).toEqual(["owl", 14]);
    expect([whole.lead, whole.dutySeq]).toEqual(["owl", 14]);
  });

  test("a decision on a spec it saved counts (#3751)", () => {
    const { on, whole } = goesOn("a decision on a spec saved before the rules knew its words");
    for (const s of [on, whole]) expect([refusedIn(s), s.specs.get(1)?.result?.verdict]).toEqual([[], "accepted"]);
  });

  test("a decision older than the words of a saved spec counts as it did, because the state doesn't say since when they stand", () => {
    const c = cases.find((x) => x.name === "accepted, and the words changed meanwhile")!;
    const base = { ...baseAt(c, 4), rules: 38 };
    for (const spec of base.specs ?? []) delete spec.wordsAt;
    const rest = c.messages.filter((m) => m.seq > 4);
    const s = fold(rest, c.roster, now, null, null, base);
    expect([refusedIn(s), s.specs.get(1)?.result?.verdict]).toEqual([[], "accepted"]);
  });
});

test("a tick keeps the line end of its line", () => {
  expect(tickDoneWhen("- [ ] green\r\n- [ ] dry\r\n", "green", true)).toEqual({ text: "- [x] green\r\n- [ ] dry\r\n" });
  expect(tickDoneWhen("- [ ]\r\n- [ ] dry\n- [x] gate\r", "gate", false)).toEqual({ text: "- [ ]\r\n- [ ] dry\n- [ ] gate\r" });
});
