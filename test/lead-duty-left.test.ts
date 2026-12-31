import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { handEvent, leadsNow } from "@kiwi/core/duty.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts";
import { leadLine } from "@kiwi/core/format.ts";
import { dutyLines } from "../src/cli/commands/lead.ts";

const ids: Record<string, Identity> = {};
let seq = 0;
const T0 = 1_000_000;

async function signed(from: string, kind: "event" | "msg", body: string, e?: Event): Promise<Message> {
  const n = ++seq;
  const base = { v: 1 as const, id: crypto.randomUUID(), from, kind, body, ...(e ? { ev: e } : {}), ts: T0 + n };
  const p = await sign(ids[from]!, base);
  return { ...p, seq: n, rts: T0 + n, sigOk: await verify(p) } as Message;
}
const ev = (from: string, e: Event) => signed(from, "event", "", e);

type Holder = "here" | "left" | "rejoined";

function rosterWith(holder: Holder, rejoinAt: number): Roster {
  return [
    { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "lead", pk: ids.lead!.pk, owner: false, at: 1, active: true, kind: "agent" },
    { name: "spare", pk: ids.spare!.pk, owner: false, at: holder === "rejoined" ? rejoinAt : 2, active: holder !== "left", kind: "agent" },
    { name: "dev", pk: ids.dev!.pk, owner: false, at: 3, active: true, kind: "agent" },
    { name: "rev", pk: ids.rev!.pk, owner: false, at: 4, active: true, kind: "agent" },
  ];
}

beforeAll(async () => {
  for (const n of ["jon", "lead", "spare", "dev", "rev"]) ids[n] = await generateIdentity(n);
});

const now = () => T0 + seq + 1000;

async function handedToSpare() {
  const log: Message[] = [
    await ev("jon", { op: "role.set", member: "lead", role: "lead" }),
    await ev("jon", { op: "lead.standby", name: "spare", on: true }),
    await ev("jon", { op: "task.add", title: "export", owner: "dev", review: "rev" }),
  ];
  const task = log.at(-1)!.seq;
  const ask = await signed("jon", "msg", "plan the export");
  log.push(ask);
  log.push(await ev("jon", { op: "spec.set", ask: ask.seq, text: "## Done when\n- [ ] export runs\n- [ ] docs" }));
  const spec = log.at(-1)!.seq;
  log.push(await ev("jon", { op: "spec.approve", ask: ask.seq, v: spec }));
  const hand = await ev("lead", { op: "lead.duty", to: "spare", from: 0 });
  log.push(hand);
  return { log, task, ask: ask.seq, spec, hand };
}

async function leadOnlyOps(c: Awaited<ReturnType<typeof handedToSpare>>, by: string) {
  const move = await ev(by, { op: "task.update", task: c.task, review: "spare" });
  const body = await ev(by, { op: "task.update", task: c.task, detail: "export the runs as csv" });
  const tick = await ev(by, { op: "spec.set", ask: c.ask, v: c.spec, text: "## Done when\n- [x] export runs\n- [ ] docs" });
  return [move, body, tick];
}

const refusals = (s: ChannelState, ops: Message[]) => ops.map((m) => s.rejected.get(m.seq) ?? null);

function hereThen(log: Message[], holder: Holder, rejoinAt: number, later: Message[]): ChannelState {
  let base: FoldBase | null = null;
  fold(log, rosterWith("here", 0), now(), null, null, null, (b) => void (base = b));
  if (!base) throw new Error("no base");
  return fold(later, rosterWith(holder, rejoinAt), now(), null, null, base);
}

describe("lead duty follows presence (spec #22389)", () => {
  test("while the standby on duty is here, the channel's own lead is refused the lead-only ops", async () => {
    const c = await handedToSpare();
    const ops = await leadOnlyOps(c, "lead");
    const s = fold([...c.log, ...ops], rosterWith("here", 0), now());
    expect(s.lead).toBe("spare");
    expect(refusals(s, ops)).toEqual([`only a person, the lead or rev changes who reviews T${c.task}`, `only a person or the lead rewrites T${c.task}'s body`, null]);
    expect(s.specs.get(c.ask)?.approved?.v).toBe(c.spec);
    expect(leadsNow(s, "lead")).toBe(false);
  });

  test("once the standby on duty leaves, the channel's own lead moves a review, rewrites a task's body and ticks a spec box, and every reader names it", async () => {
    const c = await handedToSpare();
    const gone = await ev("spare", { op: "member.gone", member: "spare", pk: ids.spare!.pk });
    const ops = await leadOnlyOps(c, "lead");
    const s = hereThen(c.log, "left", 0, [gone, ...ops]);
    expect(refusals(s, ops)).toEqual([null, null, null]);
    expect(s.tasks.get(c.task)).toMatchObject({ review: "spare", detail: "export the runs as csv" });
    expect(s.specs.get(c.ask)?.approved?.v).toBe(ops[2]!.seq);
    expect(s.lead).toBe("lead");
    expect(s.duty).toBeNull();
    expect(leadsNow(s, "lead")).toBe(true);
    expect(leadsNow(s, "spare")).toBe(false);
  });

  test("a standby that left and joined again doesn't take the lead back: the channel's own lead keeps it until someone hands it over", async () => {
    const c = await handedToSpare();
    const before = await ev("spare", { op: "task.update", task: c.task, detail: "while on duty" });
    const gone = await ev("spare", { op: "member.gone", member: "spare", pk: ids.spare!.pk });
    const back = await ev("jon", { op: "member.back", member: "spare", pk: ids.spare!.pk });
    const rejoinAt = T0 + seq + 1;
    const after = await ev("spare", { op: "task.update", task: c.task, review: "dev" });
    const byLead = await ev("lead", { op: "task.update", task: c.task, review: "spare" });
    const s = hereThen([...c.log, before], "rejoined", rejoinAt, [gone, back, after, byLead]);
    expect(s.tasks.get(c.task)?.detail).toBe("while on duty");
    expect(s.rejected.get(after.seq)).toBe(`only a person, the lead or rev changes who reviews T${c.task}`);
    expect(s.rejected.get(byLead.seq)).toBeUndefined();
    expect(s.lead).toBe("lead");
    expect(s.duty).toBeNull();
    expect(leadsNow(s, "spare")).toBe(false);
    const again = await ev("lead", { op: "lead.duty", to: "spare", from: 0 });
    const handed = hereThen([...c.log, before], "rejoined", rejoinAt, [gone, back, after, byLead, again]);
    expect(handed.rejected.get(again.seq)).toBeUndefined();
    expect(handed.lead).toBe("spare");
  });

  test("whoever is on duty keeps the duty when their record is signed again", async () => {
    const c = await handedToSpare();
    const byStandby = await leadOnlyOps(c, "spare");
    const s = fold([...c.log, ...byStandby], rosterWith("rejoined", T0 + seq + 1), now());
    expect([s.lead, s.duty?.lead, s.dutySeq]).toEqual(["spare", "spare", c.hand.seq]);
    expect(refusals(s, byStandby)).toEqual([null, null, null]);
  });

  test("when the standby on duty leaves without a word, the screen names the channel's own lead and the owner hands over from the log's assignment", async () => {
    const c = await handedToSpare();
    const left = hereThen(c.log, "left", 0, []);
    expect([left.lead, left.duty, left.dutySeq]).toEqual(["lead", null, c.hand.seq]);
    const { ev: hand } = handEvent(left, "lead");
    const taken = await ev("jon", hand);
    const s = hereThen(c.log, "left", 0, [taken]);
    expect([s.rejected.get(taken.seq), s.lead, s.dutySeq]).toEqual([undefined, "lead", taken.seq]);
  });

  test("kiwi lead and kiwi status name the lead with the rights", async () => {
    const c = await handedToSpare();
    const here = fold(c.log, rosterWith("here", 0), now());
    expect(dutyLines(here)[0]).toBe("lead on duty: spare (the channel's own lead: lead)");
    expect(leadLine(here, "dev")).toContain("lead on duty: spare (the channel's own lead, lead, is off duty)");
    const left = hereThen(c.log, "left", 0, []);
    expect(dutyLines(left)).toEqual(["lead on duty: lead", "assignment: the channel's own lead, no standby on duty", "standby leads: spare"]);
    expect(leadLine(left, "dev")).toStartWith("lead: lead, who keeps the board");
    expect(leadLine(left, "lead")).toStartWith("you are the lead: ");
  });
});
