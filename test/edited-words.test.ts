import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { offDutyLines } from "@kiwi/core/duty.ts";
import { askLine } from "@kiwi/core/format.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { folded } from "@kiwi/core/state/fold-on.ts";
import saved from "../rust/kiwi-core/vectors/rules_40.json" with { type: "json" };

const { now, edited } = saved as unknown as { now: number; edited: { roster: Roster; cases: { name: string; messages: Message[]; words?: string; said?: string; refused: number[] }[] } };
const { roster } = edited;

function on(messages: readonly Message[], from: FoldBase | null, through = Infinity): { state: ChannelState; base: FoldBase } {
  const kept: { base?: FoldBase } = {};
  const part = messages.filter((m) => m.seq > (from?.n ?? 0) && m.seq <= through);
  const state = fold(part, roster, now, null, null, from, (b) => void (kept.base = b));
  return { state, base: baseFromWire(JSON.parse(JSON.stringify(toWire(kept.base!))))! };
}

const view = (s: ChannelState) => ({ heads: [...s.askHeads.values()], offDuty: s.offDuty, tasks: [...s.tasks.values()] });

function withFirstWords(base: FoldBase, rules: number): FoldBase {
  const changed = new Set(base.edits.map(([seq]) => seq));
  return {
    ...base,
    rules,
    ...(base.askHeads ? { askHeads: base.askHeads.map((h) => (changed.has(h.id) ? { ...h, words: "first words" } : h)) } : {}),
    ...(base.offDuty ? { offDuty: { ...base.offDuty, notes: base.offDuty.notes.map((n) => (n.kind === "answer" && changed.has(n.seq) ? { ...n, said: "first words" } : n)) } } : {}),
  };
}

describe.each(edited.cases)("$name", ({ messages, words, said, refused }) => {
  const whole = on(messages, null).state;

  test("what is shown says what it says now", () => {
    expect([...whole.rejected.keys()]).toEqual(refused);
    if (words !== undefined) {
      const head = whole.askHeads.get(1)!;
      expect([head.words, head.goal]).toEqual([words, "the goal"]);
      expect(askLine(whole, head, "ana")).toContain(words.trim().slice(0, 40));
    } else {
      expect(whole.offDuty?.notes[0]).toMatchObject({ kind: "answer", said });
      expect(offDutyLines(whole, "jow", 3, 11_501).join("\n")).toContain(`answered by dev (#4): ${said}`);
    }
  });

  test("from a saved state, from one saved from it, and message by message", () => {
    for (const { seq: cut } of messages) {
      const { base } = on(messages, null, cut);
      for (const { seq: then } of messages.filter((m) => m.seq >= cut)) expect(view(on(messages, on(messages, base, then).base).state)).toEqual(view(whole));
      const stepped = folded(
        messages.filter((m) => m.seq <= cut),
        roster,
        now,
      );
      const before = JSON.stringify(view(stepped.state));
      const after = stepped.next(
        messages.filter((m) => m.seq > cut),
        now,
      );
      if (after) expect(view(after)).toEqual(view(whole));
      expect(JSON.stringify(view(stepped.state))).toBe(before);
    }
  });

  test.each([38, 40])("a state saved with rules %i that has the first words and the edit gets the new ones", (rules) => {
    for (const { seq: cut } of messages) expect(view(on(messages, withFirstWords(on(messages, null, cut).base, rules)).state)).toEqual(view(whole));
  });
});
