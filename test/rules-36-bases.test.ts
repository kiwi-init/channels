import { describe, expect, test } from "bun:test";
import { baseFromWire, toWire } from "@kiwi/core/base-wire.ts";
import { offDutyLines } from "@kiwi/core/duty.ts";
import { FOLD_RULES, olderRules, type Message } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { stepById } from "@kiwi/core/steps.ts";
import saved from "../rust/kiwi-core/vectors/rules_36_bases.json";
import saved37 from "../rust/kiwi-core/vectors/rules_37_bases.json";

type Saved = { now: number; roster: Roster; cases: { name: string; messages: Message[]; base: FoldBase }[] };
const { now, roster, cases: cases36 } = saved as unknown as Saved;
const cases = [...cases36, ...(saved37 as unknown as Saved).cases];
const named = (name: string) => cases.find((c) => c.name === name)!;

function folded(name: string) {
  const { messages, base } = named(name);
  const kept: { own?: FoldBase; next?: FoldBase } = {};
  fold(
    messages.filter((m) => m.seq <= base.n),
    roster,
    now,
    null,
    null,
    null,
    (b) => void (kept.own = b),
  );
  const rest = messages.filter((m) => m.seq > base.n);
  const on = (from: FoldBase, keep?: (b: FoldBase) => void) => fold(rest, roster, now, null, null, structuredClone(from), keep);
  const older = on(base, (b) => void (kept.next = b));
  return { whole: fold(messages, roster, now), older, own: on(kept.own!), next: kept.next! };
}

const offDuty = (s: ChannelState, me: string) => offDutyLines(s, me, 5, 6003).join("\n");

describe("a base the rules-36 core saved (#3536)", () => {
  test("a run it saw succeed still ends its step, and waits and holds are as they were", () => {
    const { whole, older, own, next } = folded("a run that succeeded before the base still ends its step");
    expect([...older.rejected]).toEqual([]);
    expect(stepById(older.tasks.get(3)!, "s1")!.progress.kind).toBe("ended");
    expect([older, own].map((s) => [...s.tasks.values()])).toEqual([[...whole.tasks.values()], [...whole.tasks.values()]]);
    expect(older.github.runs).toEqual(whole.github.runs);
    expect([next.rules, olderRules(next), FOLD_RULES]).toEqual([36, true, 40]);
  });

  test("an answer whose question lost its room there shows only its number; a base of today keeps the room", () => {
    const { whole, older, own } = folded("a question asked in a members-only room long before the base");
    for (const s of [whole, older, own]) expect([...s.rejected]).toEqual([]);
    for (const me of ["spare", "zed"]) {
      expect(offDuty(older, me)).toContain("#3, answered by spare (#6001)");
      expect(offDuty(older, me)).not.toContain("blue pot");
      expect(offDuty(own, me)).toBe(offDuty(whole, me));
    }
    expect(offDuty(own, "spare")).toContain("#3, answered by spare (#6001): under the blue pot");
    expect(offDuty(own, "zed")).toContain("#3, answered by spare (#6001): from a room you are not in");
    expect(offDuty(own, "zed")).toContain("#4, answered by spare (#6002): eu-west-3");
    expect([own.roomOf.get(3), own.roomOf.get(6001), older.roomOf.get(3)]).toEqual(["hutroom1", "hutroom1", undefined]);
  });

  test("the words stay hidden when another base is saved between a clarification and the answer", () => {
    for (const name of ["a clarification in between, after one base of 36", "a clarification in between, after two bases of 36"]) {
      const { messages, base } = named(name);
      const { whole, own } = folded(name);
      expect(offDuty(whole, "spare")).toContain("#3, answered by spare (#6002): under the blue pot");
      for (let cut = base.n; cut < 6003; cut++) {
        const kept: { base?: FoldBase } = {};
        fold(
          messages.filter((m) => m.seq > base.n && m.seq <= cut),
          roster,
          now,
          null,
          null,
          structuredClone(base),
          (b) => void (kept.base = baseFromWire(JSON.parse(JSON.stringify(toWire(b)))) ?? undefined),
        );
        const s = fold(
          messages.filter((m) => m.seq > cut),
          roster,
          now,
          null,
          null,
          kept.base!,
        );
        expect([...s.rejected]).toEqual([]);
        if (base.n === 6000 && cut === 6001) expect(kept.base!.roomUnknown).toEqual([6001]);
        for (const me of ["spare", "zed"]) {
          expect(offDuty(s, me)).toContain("#3, answered by spare (#6002)");
          expect(offDuty(s, me)).not.toContain("blue pot");
          expect(offDuty(own, me)).toBe(offDuty(whole, me));
        }
      }
    }
  });
});

describe("a base the rules-37 core saved", () => {
  test("a landing closed without its step, which 37 accepted: refused from the whole log and from a base before it, kept by a base after it until the log is read again", () => {
    const before = folded("a landing task closed without naming its step, base saved before it");
    const after = folded("a landing task closed without naming its step, base saved after it");
    for (const s of [before.whole, before.older, before.own, after.whole, after.own]) {
      expect(s.tasks.get(2)!.state).toBe("landing");
    }
    for (const s of [before.whole, before.older, before.own, after.whole]) expect(s.rejected.get(6)).toContain("this command names no step");
    expect(after.older.tasks.get(2)).toMatchObject({ state: "done", closedWith: "not needed" });
    expect([after.next.rules, olderRules(after.next)]).toEqual([37, true]);
  });
});
