import { expect, test } from "bun:test";
import { baseFromWire } from "@kiwi/core/base-wire.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { fold, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { outsideOf } from "@kiwi/core/state/outside.ts";
import { wants } from "../src/agent/wants.ts";
import v from "../rust/kiwi-core/vectors/outside.json";

const messages = v.messages as unknown as Message[];

function folded(name: string | null) {
  const from: FoldBase | null = name === null ? null : baseFromWire(v.bases[name as keyof typeof v.bases]);
  const state = fold(name === null ? messages : [], v.roster as unknown as Roster, v.now, null, null, from);
  return { state, saved: from?.olderPlaces };
}

test("which lines are in a direct conversation of others, with the whole history and with a trimmed one", () => {
  expect(v.cases.length).toBe(15);
  for (const c of v.cases) {
    if (c.me === null) continue;
    const { state, saved } = folded(c.base);
    const outside = outsideOf(state, saved, c.me);
    const sure = messages.filter((m) => outside.surelyHides(m)).map((m) => m.seq);
    const unsure = messages.filter((m) => outside.hides(m) && !outside.surelyHides(m)).map((m) => m.seq);
    const facts = ["answering #1", "answering #15", "colour"].filter((key) => outside.hidesFact(key));
    const me = c.me;
    const heard = messages.filter((m) => outside.hides(m) && wants(me, m, state, { all: true }, saved)).map((m) => m.seq);
    expect({ base: c.base, me, hidden: sure, unsure, facts, heard }).toEqual(c as never);
    expect([outside.hidesRoom("two"), outside.hidesRoom("three")]).toEqual([c.hidden.length > 0, false]);
  }
});
