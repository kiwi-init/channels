import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts";
import { moverOf, moverText } from "@kiwi/core/mover.ts";
import { noReviewerWarning } from "../src/cli/no-reviewer.ts";
import type { Persona } from "@kiwi/core/personality.ts";

const ids: Record<string, Identity> = {};
let seq = 0;
async function ev(from: string, e: Event): Promise<Message> {
  seq++;
  const p = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind: "event" as const, body: "", ts: seq, ev: e });
  return { ...p, seq, rts: seq, sigOk: await verify(p) };
}

const persona = (role: Persona["role"]): Persona => ({ name: role, role, capabilities: [], areas: [], instructions: "" });
let roster: Roster;
beforeAll(async () => {
  for (const n of ["jon", "owl", "win", "mac", "kim"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "owl", pk: ids.owl!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
    { name: "win", pk: ids.win!.pk, owner: false, at: 2, active: true, kind: "agent", persona: persona("builder") },
    { name: "mac", pk: ids.mac!.pk, owner: false, at: 3, active: true, kind: "agent", persona: persona("reviewer") },
    { name: "kim", pk: ids.kim!.pk, owner: false, at: 4, active: true, kind: "agent", persona: persona("reviewer") },
  ];
});

const S1 = "sessionAAAAAAAA1";
const S2 = "sessionBBBBBBBB2";
const state = (log: Message[]): ChannelState => fold(log, roster);

async function bothReviewersSpent(): Promise<{ log: Message[]; verdicts: [number, number] }> {
  const log: Message[] = [
    await ev("jon", { op: "review.reset.set", on: true }),
    await ev("mac", { op: "card", harness: "codex", session: S1 }),
    await ev("kim", { op: "card", harness: "agy", session: S2 }),
  ];
  const verdicts: number[] = [];
  for (const who of ["mac", "kim"]) {
    const t = await ev("owl", { op: "task.add", title: `for ${who}`, owner: "win", review: who });
    log.push(t, await ev("win", { op: "task.update", task: t.seq, state: "review", at: "a1" }));
    const v = await ev(who, { op: "task.update", task: t.seq, state: "done", verdict: "approved", round: 1, at: "a1" });
    log.push(v);
    verdicts.push(v.seq);
  }
  return { log, verdicts: [verdicts[0]!, verdicts[1]!] };
}

describe("a review open to anyone, with no reviewer able to take it", () => {
  test("filing it --review any warns, naming each reviewer and why it is blocked", async () => {
    const { log, verdicts } = await bothReviewersSpent();
    const add = await ev("owl", { op: "task.add", title: "nobody can review", owner: "win", review: "*" });
    const s = state([...log, add]);
    const warning = noReviewerWarning(s.members, s.tasks.get(add.seq)!);
    expect(warning).toBe(
      `warning: no reviewer can take it: mac needs a fresh session since verdict #${verdicts[0]}, kim needs a fresh session since verdict #${verdicts[1]}; the lead gives T${add.seq} a reviewer, or one of them starts a new session`,
    );
  });

  test("opening its round warns the same, and the lead's move line says it", async () => {
    const { log, verdicts } = await bothReviewersSpent();
    const add = await ev("owl", { op: "task.add", title: "nobody can review", owner: "win", review: "*" });
    const s = state([...log, add, await ev("win", { op: "task.update", task: add.seq, state: "review", at: "r1" })]);
    const t = s.tasks.get(add.seq)!;
    expect(noReviewerWarning(s.members, t)).toContain(`mac needs a fresh session since verdict #${verdicts[0]}`);
    expect(moverText(moverOf(s, t, Date.now())!)).toBe(
      `owl to give it a reviewer (no reviewer can take it: mac needs a fresh session since verdict #${verdicts[0]}, kim needs a fresh session since verdict #${verdicts[1]})`,
    );
  });

  test("a reviewer that has worked on it counts as blocked too", async () => {
    const { log } = await bothReviewersSpent();
    const add = await ev("owl", { op: "task.add", title: "kim built it", owner: "kim", review: "*" });
    const s = state([...log, await ev("kim", { op: "card", harness: "agy", session: "sessionCCCCCCCC3" }), add]);
    expect(noReviewerWarning(s.members, s.tasks.get(add.seq)!)).toContain("kim has worked on it");
  });

  test("once one reviewer starts a new session, nothing warns and the move line is plain", async () => {
    const { log } = await bothReviewersSpent();
    const add = await ev("owl", { op: "task.add", title: "mac is back", owner: "win", review: "*" });
    const s = state([...log, await ev("mac", { op: "card", harness: "codex", session: "sessionDDDDDDDD4" }), add, await ev("win", { op: "task.update", task: add.seq, state: "review", at: "r1" })]);
    const t = s.tasks.get(add.seq)!;
    expect(noReviewerWarning(s.members, t)).toBeNull();
    expect(moverText(moverOf(s, t, Date.now())!)).toBe("owl to give it a reviewer");
  });

  test("a named reviewer, or a channel with no reviewer role, reads as before", async () => {
    const { log } = await bothReviewersSpent();
    const named = await ev("owl", { op: "task.add", title: "named", owner: "win", review: "owl" });
    const s = state([...log, named]);
    expect(noReviewerWarning(s.members, s.tasks.get(named.seq)!)).toBeNull();
    const none = await ev("owl", { op: "task.add", title: "no reviewers", owner: "win", review: "*" });
    const plain = fold([...log, none], roster.slice(0, 3));
    const t = plain.tasks.get(none.seq)!;
    expect(noReviewerWarning(plain.members, t)).toBeNull();
  });
});
