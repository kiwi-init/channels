import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { EVENT_OPS_VERSION, GITHUB_CLOSED_KEEP_MS, type Event, type Message, NUMBERED_OPS } from "@kiwi/core/protocol.ts";
import { wellFormed } from "@kiwi/core/protocol-checks.ts";
import { fold, type FoldBase, type Roster, type Task } from "@kiwi/core/state.ts";
import { landingStep, seenBy } from "@kiwi/core/state/assignments.ts";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const placeOn = (computer: string, path: string) => ({ computer, path, branch: null, head: HEAD });
const facts = (path: string, head = HEAD) => ({ path, branch: null, head, subject: "work", dirty: ["edited.ts"] });

const ids: Record<string, Identity> = {};
let roster: Roster;
let seq = 0;
let clock = 0;
let log: Message[] = [];

beforeAll(async () => {
  for (const n of ["jon", "owl", "ann", "bob", "rev"]) ids[n] = await generateIdentity(n);
  const agent = (name: string, at: number) => ({ name, pk: ids[name]!.pk, owner: false, at, active: true, kind: "agent" as const });
  roster = [{ name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" }, { ...agent("owl", 1), role: "lead" }, agent("ann", 2), agent("bob", 3), agent("rev", 4)];
});

beforeEach(() => {
  seq = 0;
  clock = 0;
  log = [];
});

async function raw(from: string, ev: Event, ops = NUMBERED_OPS): Promise<number> {
  seq++;
  const p = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind: "event" as const, body: "", ts: clock + seq, ops, ev });
  expect([ev, wellFormed(p)]).toEqual([ev, true]);
  log.push({ ...p, seq, rts: clock + seq, sigOk: await verify(p) });
  return seq;
}

async function say(from: string, about: number, on?: number): Promise<number> {
  seq++;
  const p = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind: "msg" as const, body: "on it", ts: seq, task: about, ...(on !== undefined ? { on } : {}) });
  expect(wellFormed(p)).toBe(true);
  log.push({ ...p, seq, rts: seq, sigOk: await verify(p) });
  return seq;
}

const state = () => {
  const whole = fold(log, roster, seq);
  let base: FoldBase | undefined;
  fold(log.slice(0, Math.floor(log.length / 2)), roster, seq, undefined, undefined, undefined, (b) => (base = JSON.parse(JSON.stringify(b)) as FoldBase));
  const resumed = fold(log, roster, seq, undefined, undefined, base);
  expect([...resumed.tasks]).toEqual([...whole.tasks]);
  return whole;
};
const SEEN = ["task.update", "task.claim", "task.first", "task.delete", "task.wait", "task.wait.end", "task.landed", "task.steps"];
const seenNow = (id: number): number => seenBy(state().numbered!, task(id));
const endsTask = (ev: Event): boolean => ev.op === "task.delete" || (ev.op === "task.update" && (ev.state === "done" || ev.state === "cancelled"));

async function send(from: string, ev: Event, ops = NUMBERED_OPS): Promise<number> {
  const now = fold(log, roster, seq);
  const about = "task" in ev && ev.task !== undefined && SEEN.includes(ev.op) ? now.tasks.get(ev.task) : undefined;
  if (now.numbered === null || !about || about.owner === from || "on" in ev || "seen" in ev) return raw(from, ev, ops);
  const step = endsTask(ev) && !("step" in ev) ? landingStep(about)?.id : undefined;
  return raw(from, { ...ev, seen: seenBy(now.numbered, about), ...(step ? { step } : {}) } as Event, ops);
}

const task = (id: number) => state().tasks.get(id)!;
const refusal = (at: number) => state().rejected.get(at);

const on = () => send("jon", { op: "numbered.set", on: true });
const add = (owner?: string, review = "rev") => send("owl", { op: "task.add", title: "Work", review, ...(owner ? { owner } : {}) });
const hold = (from: string, id: number, at: number, name = `hold-${from}-${at}`, path = `/w/${name}`) => send(from, { op: "task.hold", task: id, on: at, hold: name, place: placeOn("laptop", path) });
const give = (id: number, to: string, from = "owl") => send(from, { op: "task.update", task: id, owner: to });

type Late = { name: string; event: (id: number, n: number) => Event };
const LATE: Late[] = [
  { name: "sends for review", event: (id, n) => ({ op: "task.update", task: id, state: "review", at: HEAD, on: n }) },
  { name: "adds proof", event: (id, n) => ({ op: "task.update", task: id, proof: { url: "https://example.com/p" }, on: n }) },
  { name: "finishes", event: (id, n) => ({ op: "task.update", task: id, state: "done", on: n }) },
  { name: "takes it back", event: (id, n) => ({ op: "task.update", task: id, owner: "ann", state: "doing", on: n }) },
  { name: "writes a checkpoint", event: (id, n) => ({ op: "task.update", task: id, note: "where I am", checkpoint: true, on: n }) },
  { name: "mixes a note with proof", event: (id, n) => ({ op: "task.update", task: id, note: "done", title: "Mine", proof: { url: "https://example.com/p" }, on: n }) },
  { name: "lands", event: (id, n) => ({ op: "task.landed", task: id, artifact: { kind: "run", id: "run-1" }, on: n }) },
  { name: "waits", event: (id, n) => ({ op: "task.wait", task: id, reason: "a build", on: n }) },
  { name: "ends a wait", event: (id, n) => ({ op: "task.wait.end", task: id, on: n }) },
  { name: "saves a snapshot", event: (id, n) => ({ op: "task.snapshot", task: id, ...facts("/w/other"), on: n }) },
  { name: "claims", event: (id) => ({ op: "task.claim", task: id }) },
];

describe("off, the default", () => {
  test("nothing is numbered or refused, a number on an event changes nothing, and a hold does nothing", async () => {
    const t = await add("ann");
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: 999 });
    expect(task(t)).toMatchObject({ state: "review", owner: "ann" });
    expect(task(t).assigned).toBeUndefined();
    const held = await hold("ann", t, t);
    expect(refusal(held)).toBe("this channel doesn't number its assignments");
    await give(t, "bob");
    const late = await send("ann", { op: "task.update", task: t, proof: { url: "https://example.com/p" } });
    expect(refusal(late)).toBeUndefined();
    expect(task(t)).toMatchObject({ state: "review", owner: "bob" });
    expect(task(t).rounds.at(-1)?.result.kind).toBe("open");
    await send("bob", { op: "task.snapshot", task: t, ...facts("/w/b"), on: 4 });
    expect(task(t).snapshot).toEqual({ ...facts("/w/b"), seq, by: "bob", ts: seq });
    expect(task(t).past).toBeUndefined();
  });

  test("only the owner switches it, and switching off gives today's rules back", async () => {
    const byLead = await send("owl", { op: "numbered.set", on: true });
    expect(refusal(byLead)).toBe("only the owner turns numbered assignments on or off");
    const first = await on();
    await on();
    expect(state().numbered).toBe(first);
    const t = await add("ann");
    expect(task(t).assigned).toEqual({ seq: t, since: t });
    await send("jon", { op: "numbered.set", on: false });
    expect(state().numbered).toBeNull();
    expect(task(t).assigned).toBeUndefined();
    const free = await send("ann", { op: "task.update", task: t, state: "doing" });
    expect(refusal(free)).toBeUndefined();
  });
});

test("a build that only folds the numbers can't switch them on", async () => {
  expect(EVENT_OPS_VERSION).toBeLessThan(NUMBERED_OPS);
  const early = await send("jon", { op: "numbered.set", on: true }, EVENT_OPS_VERSION);
  expect(refusal(early)).toBe("numbered assignments are turned on from a newer version of Channels");
  expect(state().numbered).toBeNull();
});

describe("the number", () => {
  test("a task owned before the switch counts from the switch, and one hold takes it", async () => {
    const t = await add("ann");
    const s = await on();
    const bare = await send("ann", { op: "task.update", task: t, state: "doing" });
    expect(refusal(bare)).toBe(`T${t} is with ann since #${s}, held by another session or none yet`);
    const h = await hold("ann", t, s);
    expect(task(t).assigned).toEqual({ seq: h, since: s, hold: `hold-ann-${s}`, place: placeOn("laptop", `/w/hold-ann-${s}`) });
    await send("ann", { op: "task.update", task: t, state: "doing", on: h });
    expect(task(t).state).toBe("doing");
  });

  test("of two first holds only the one the channel took first counts, in either order", async () => {
    for (const order of [
      ["holdOne1", "holdTwo2"],
      ["holdTwo2", "holdOne1"],
    ] as const) {
      seq = 0;
      log = [];
      await on();
      const t = await add("ann");
      const a = await hold("ann", t, t, order[0]);
      const b = await hold("ann", t, t, order[1]);
      expect(refusal(a)).toBeUndefined();
      expect(refusal(b)).toBe(`T${t} is with ann since #${t}`);
      expect(task(t).assigned).toMatchObject({ seq: a, hold: order[0] });
    }
  });

  test("a hold sent twice after a lost reply makes no second takeover", async () => {
    await on();
    const t = await add("ann");
    const h = await hold("ann", t, t, "samehold");
    const again = await hold("ann", t, t, "samehold");
    expect(refusal(again)).toBeDefined();
    expect(task(t).assigned).toMatchObject({ seq: h, hold: "samehold" });
    expect(task(t).past).toBeUndefined();
  });

  test("a replacement session takes over: the first one's delayed work is refused and its place is kept", async () => {
    await on();
    const t = await add("ann");
    const one = await hold("ann", t, t, "first-session", "/w/ann-1");
    await send("ann", { op: "task.snapshot", task: t, ...facts("/w/ann-1"), on: one });
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: one });
    const two = await hold("ann", t, one, "second-session", "/w/ann-2");
    expect(task(t)).toMatchObject({ state: "review", assigned: { seq: two, since: t } });
    for (const late of LATE) expect([late.name, refusal(await send("ann", late.event(t, one))) !== undefined && late.name]).toEqual([late.name, late.name === "saves a snapshot" ? false : late.name]);
    expect(task(t).past).toMatchObject([{ seq: one, owner: "ann", place: placeOn("laptop", "/w/ann-1"), snapshot: { path: "/w/ann-1" }, late: { path: "/w/other" } }]);
    expect(task(t).snapshot).toBeUndefined();
    await send("ann", { op: "task.update", task: t, state: "review", at: NEXT, on: two });
    expect(task(t).rounds.at(-1)?.at).toBe(NEXT);
  });
});

describe("the task moves from ann to bob", () => {
  async function moved(): Promise<{ t: number; a: number; b: number }> {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t, "ann-session", "/w/ann");
    await send("ann", { op: "task.snapshot", task: t, ...facts("/w/ann"), on: a });
    const g = await give(t, "bob");
    const b = await hold("bob", t, g, "bob-session", "/w/bob");
    return { t, a, b };
  }

  for (const late of LATE)
    for (const numbered of [true, false])
      test(`ann ${late.name} late, ${numbered ? "with its old number" : "with no number"}: refused whole`, async () => {
        const { t, a } = await moved();
        const before = structuredClone(task(t)) as Task;
        const ev = late.event(t, a);
        if (!numbered && "on" in ev) delete ev.on;
        const at = await raw("ann", ev);
        const now = structuredClone(task(t)) as Task;
        if (late.name === "saves a snapshot" && numbered) {
          expect(refusal(at)).toBeUndefined();
          expect(now.past?.[0]?.late?.path).toBe("/w/other");
          delete now.past?.[0]?.late;
        } else expect(refusal(at)).toMatch(/with bob|owned by bob|or bob lands|only T\d+'s owner/);
        for (const x of [before, now]) delete x.clock;
        expect({ ...now, updatedAt: 0 }).toEqual({ ...before, updatedAt: 0 });
      });

  test("a note with nothing else passes from anyone, with any number", async () => {
    const { t, a } = await moved();
    for (const [from, n] of [
      ["ann", a],
      ["ann", undefined],
      ["rev", undefined],
      ["bob", undefined],
    ] as const)
      expect(refusal(await send(from, { op: "task.update", task: t, note: `from ${from}`, ...(n ? { on: n } : {}) }))).toBeUndefined();
    expect(task(t).notes.length).toBe(4);
  });

  test("bob's own work goes through, and its review ends the task", async () => {
    const { t, b } = await moved();
    await send("bob", { op: "task.update", task: t, state: "review", at: HEAD, on: b });
    const round = task(t).rounds.at(-1)!.n;
    await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round, at: HEAD });
    expect(task(t)).toMatchObject({ state: "done", approvedBy: "rev", owner: "bob" });
  });

  test("ann may save its left work once, on its own record, and bob's snapshot stays", async () => {
    const { t, a, b } = await moved();
    await send("bob", { op: "task.snapshot", task: t, ...facts("/w/bob"), on: b });
    const theirs = await send("bob", { op: "task.snapshot", task: t, ...facts("/w/x"), on: a });
    expect(refusal(theirs)).toBeDefined();
    await send("ann", { op: "task.snapshot", task: t, ...facts("/w/ann", NEXT), on: a });
    const twice = await send("ann", { op: "task.snapshot", task: t, ...facts("/w/ann"), on: a });
    expect(refusal(twice)).toContain("was already saved again");
    expect(task(t).snapshot?.path).toBe("/w/bob");
    expect(task(t).past).toMatchObject([{ seq: a, owner: "ann", place: { path: "/w/ann" }, snapshot: { head: HEAD }, late: { head: NEXT } }]);
  });

  test("and back to ann: its first session's number is still dead", async () => {
    const { t, a } = await moved();
    const g = await give(t, "ann");
    for (const late of LATE.filter((l) => l.name !== "saves a snapshot")) expect(refusal(await send("ann", late.event(t, a)))).toBeDefined();
    const c = await hold("ann", t, g, "ann-second");
    expect(task(t).past?.map((p) => p.owner)).toEqual(["ann", "bob"]);
    await send("ann", { op: "task.update", task: t, state: "review", at: NEXT, on: c });
    expect(task(t).state).toBe("review");
  });
});

describe("a new owner starts with no approval", () => {
  test("an open round is withdrawn and an old PASS has nothing to approve", async () => {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    await give(t, "bob");
    expect(task(t)).toMatchObject({ state: "todo", owner: "bob" });
    expect(task(t).rounds[0]?.result.kind).toBe("withdrawn");
    const pass = await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: HEAD });
    expect(refusal(pass)).toBe(`T${t} has no review round open`);
    expect(task(t).state).toBe("todo");
    expect(task(t).workedBy).toEqual(["ann", "bob"]);
  });

  test("an approved task goes back to todo, its lander can't land it, and the old approval never holds again", async () => {
    await on();
    const t = await send("owl", { op: "task.add", title: "Work", owner: "ann", review: "rev", lander: "rev", then: "run" });
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, run: { id: "run-1" }, on: a });
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: HEAD });
    expect(task(t)).toMatchObject({ state: "landing", approvedBy: "rev" });
    const g = await give(t, "bob");
    expect(task(t).state).toBe("todo");
    expect(task(t).approvedBy).toBeUndefined();
    expect(task(t).rounds.map((r) => r.result.kind)).toEqual(["withdrawn"]);
    const landed = await send("rev", { op: "task.landed", task: t, artifact: { kind: "run", id: "run-1" } });
    expect(refusal(landed)).toContain("isn't approved and landing");
    const b = await hold("bob", t, g);
    const kept = await send("bob", { op: "task.update", task: t, kept: { head: NEXT, approved: HEAD, how: "same-tree", repo: "o/r", ref: "v2", tip: HEAD }, on: b });
    expect(refusal(kept)).toContain("no approval");
  });

  test("an approved task its owner lands goes back to todo as well, with no new round", async () => {
    await on();
    const t = await send("owl", { op: "task.add", title: "Work", owner: "ann", review: "rev", then: "run" });
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: HEAD });
    expect(task(t).state).toBe("landing");
    await give(t, "bob");
    expect(task(t).state).toBe("todo");
    expect(task(t).rounds.map((r) => r.result.kind)).toEqual(["withdrawn"]);
  });

  test("a change of owner carries nothing that judges or finishes", async () => {
    await on();
    const t = await add("ann");
    for (const s of ["review", "done", "cancelled"] as const) {
      const at = await send("owl", { op: "task.update", task: t, owner: "bob", state: s });
      expect(refusal(at)).toBe(`nothing changed: T${t}'s owner and its state or review change in two steps, one after the other`);
    }
    expect(task(t).owner).toBe("ann");
  });
});

describe("a verdict counts for the round it names", () => {
  const roundless: { name: string; ev: { state: "done" | "doing"; verdict?: "approved" | "rejected" } }[] = [
    { name: "an approval", ev: { state: "done", verdict: "approved" } },
    { name: "a rejection", ev: { state: "doing", verdict: "rejected" } },
    { name: "a plain done", ev: { state: "done" } },
  ];
  for (const from of ["rev", "owl"])
    for (const review of [from, "*"])
      for (const late of roundless)
        test(`${late.name} by ${from} with no round, reviewed by ${review}, changes nothing on bob's task before or during its review`, async () => {
          await on();
          const t = await add("ann", review);
          const a = await hold("ann", t, t);
          await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
          const b = await hold("bob", t, await give(t, "bob"));
          const says = `a verdict on T${t} names the round it judges`;
          expect(refusal(await send(from, { op: "task.update", task: t, ...late.ev }))).toBe(says);
          expect(task(t)).toMatchObject({ state: "todo", owner: "bob" });
          await send("bob", { op: "task.update", task: t, state: "review", at: NEXT, on: b });
          expect(refusal(await send(from, { op: "task.update", task: t, ...late.ev }))).toBe(says);
          expect(refusal(await send(from, { op: "task.update", task: t, ...late.ev, round: 1 }))).toBe(`round 1 of T${t} isn't the open one: round 2 is`);
          expect(refusal(await send(from, { op: "task.update", task: t, ...late.ev, round: 2, at: HEAD }))).toBe(`round 2 of T${t} is at ${NEXT}, not at ${HEAD}`);
          expect(task(t)).toMatchObject({ state: "review", owner: "bob" });
          expect(task(t).approvedBy).toBeUndefined();
          expect(refusal(await send(from, { op: "task.update", task: t, ...late.ev, round: 2, at: NEXT }))).toBeUndefined();
          expect(task(t)).toMatchObject({ state: late.ev.state, owner: "bob" });
        });

  test("with no round ever opened, a delayed approval doesn't finish bob's task", async () => {
    await on();
    const t = await add("ann");
    await hold("ann", t, t);
    await hold("bob", t, await give(t, "bob"));
    const pass = await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved" });
    expect(refusal(pass)).toBe(`a verdict on T${t} names the round it judges`);
    expect(refusal(await send("rev", { op: "task.update", task: t, state: "done", round: 1 }))).toBe(`T${t} has no review round open`);
    expect(task(t)).toMatchObject({ state: "todo", owner: "bob" });
  });

  test("the lead can't finish an open round by naming itself the reviewer, and still closes a task with a reason", async () => {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    for (const review of ["owl", null]) expect(refusal(await send("owl", { op: "task.update", task: t, state: "done", review }))).toBe(`a verdict on T${t} names the round it judges`);
    expect(task(t)).toMatchObject({ state: "review", review: "rev" });
    expect(refusal(await send("owl", { op: "task.update", task: t, state: "done", close: "not needed" }))).toBeUndefined();
    expect(task(t).state).toBe("done");
  });
});

describe("a claim with an old number", () => {
  async function freed(how: "cleared" | "left"): Promise<{ t: number; a: number }> {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t);
    await give(t, "bob");
    if (how === "cleared") await send("owl", { op: "task.update", task: t, owner: null });
    else await send("jon", { op: "member.gone", member: "bob", pk: ids.bob!.pk });
    return { t, a };
  }

  for (const how of ["cleared", "left"] as const)
    test(`doesn't take back a task whose next owner ${how === "cleared" ? "was cleared" : "left"}, and a fresh claim does`, async () => {
      const { t, a } = await freed(how);
      const before = task(t).owner;
      const late = await send("ann", { op: "task.claim", task: t, on: a, hold: "ann-again" });
      expect(refusal(late)).toMatch(how === "cleared" ? /is with nobody now$/ : /is with bob since/);
      expect(task(t)).toMatchObject({ state: "todo" });
      expect(task(t).owner).toBe(before);
      const c = await send("ann", { op: "task.claim", task: t, hold: "ann-fresh" });
      expect(refusal(c)).toBeUndefined();
      expect(task(t)).toMatchObject({ state: "doing", owner: "ann", assigned: { seq: c, hold: "ann-fresh" } });
    });
});

type Kind = { name: string; from: string; ev: (id: number) => Event; ready?: (id: number) => Promise<unknown>; review?: string; open?: true };
const wait = (id: number) => send("owl", { op: "task.wait", task: id, reason: "a build" });
const KINDS: Kind[] = [
  { name: "a landing by the step's mover", from: "rev", ev: (id) => ({ op: "task.landed", task: id, step: "s1", note: "shipped" }) },
  { name: "a wait on a step by its mover", from: "rev", ev: (id) => ({ op: "task.steps", task: id, edit: { kind: "wait", id: "s1", reason: "a build", ms: 60_000 } }) },
  { name: "a step the lead adds", from: "owl", ev: (id) => ({ op: "task.steps", task: id, edit: { kind: "add", step: { words: "tell people" } } }) },
  { name: "a wait the lead sets", from: "owl", ev: (id) => ({ op: "task.wait", task: id, reason: "a build" }) },
  { name: "a wait the lead ends", from: "owl", ev: (id) => ({ op: "task.wait.end", task: id }), ready: wait },
  { name: "a review its reviewer passes on", from: "rev", ev: (id) => ({ op: "task.update", task: id, review: "owl" }) },
  { name: "a review someone takes", from: "rev", ev: (id) => ({ op: "task.update", task: id, review: "rev", claim: true }), review: "*", open: true },
  { name: "a verdict", from: "rev", ev: (id) => ({ op: "task.update", task: id, state: "done", verdict: "approved", round: 2, at: NEXT }), open: true },
  { name: "a cancel by the lead", from: "owl", ev: (id) => ({ op: "task.update", task: id, state: "cancelled", note: "no" }) },
  { name: "a close by the lead", from: "owl", ev: (id) => ({ op: "task.update", task: id, state: "done", close: "not needed" }) },
  { name: "a new title by the lead", from: "owl", ev: (id) => ({ op: "task.update", task: id, title: "Renamed" }) },
  { name: "a new owner by the lead", from: "owl", ev: (id) => ({ op: "task.update", task: id, owner: "ann" }) },
  { name: "a review the lead asks for", from: "owl", ev: (id) => ({ op: "task.update", task: id, state: "review", at: HEAD }) },
  { name: "a message the lead links", from: "owl", ev: (id) => ({ op: "task.update", task: id, link: id }) },
  { name: "a first", from: "rev", ev: (id) => ({ op: "task.first", task: id }) },
  { name: "a delete by the lead", from: "owl", ev: (id) => ({ op: "task.delete", task: id }) },
];

describe("what someone other than the owner sends counts for the owner they saw", () => {
  async function reviewed(owner: string, id: number, on: number, at: string, round: number, approve: boolean) {
    const h = await hold(owner, id, on);
    await send(owner, { op: "task.update", task: id, state: "review", at, on: h });
    if (approve) await send("rev", { op: "task.update", task: id, state: "done", verdict: "approved", round, at });
  }

  for (const kind of KINDS)
    test(`${kind.name}: late after the next owner's work is refused whole, fresh works`, async () => {
      await on();
      const t = await send("owl", { op: "task.add", title: "Work", owner: "ann", review: kind.review ?? "rev", lander: "rev", steps: [{ words: "ship it", by: "rev" }] });
      await reviewed("ann", t, t, HEAD, 1, true);
      expect(task(t).state).toBe("landing");
      const saw = seenNow(t);
      await reviewed("bob", t, await give(t, "bob"), NEXT, 2, !kind.open);
      await kind.ready?.(t);
      const before = structuredClone(task(t)) as Task;
      expect(before).toMatchObject({ owner: "bob", state: kind.open ? "review" : "landing" });
      const late = await raw(kind.from, { ...kind.ev(t), seen: saw } as Event);
      expect(refusal(late)).toMatch(/is with bob since #\d+: look at it again before you change it$/);
      const bare = await raw(kind.from, kind.ev(t));
      expect(refusal(bare)).toMatch(/is with bob since #\d+: look at it again before you change it$/);
      const after = structuredClone(task(t)) as Task;
      for (const x of [before, after]) {
        delete x.clock;
        delete x.touched;
      }
      expect(after).toEqual(before);
      expect(refusal(await send(kind.from, kind.ev(t)))).toBeUndefined();
    });

  test("a reviewer's note counts only when it saw the task as it is now", async () => {
    await on();
    const t = await add("ann");
    await reviewed("ann", t, t, HEAD, 1, false);
    const saw = seenNow(t);
    await reviewed("bob", t, await give(t, "bob"), NEXT, 2, false);
    const clock = task(t).clock;
    await raw("rev", { op: "task.update", task: t, note: "looking", seen: saw });
    expect(task(t).clock).toEqual(clock);
    const n = await send("rev", { op: "task.update", task: t, note: "looking again" });
    expect(task(t).clock?.seq).toBe(n);
    const m = await say("rev", t);
    expect(task(t).clock?.seq).toBe(m);
  });

  test("the agent that filed a task can't cancel it late, once someone else has it", async () => {
    await on();
    const t = await send("rev", { op: "task.add", title: "Work", review: "owl" });
    const c = await send("ann", { op: "task.claim", task: t, hold: "ann-claims" });
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: c });
    await send("owl", { op: "task.update", task: t, state: "doing", verdict: "rejected", round: 1, note: "tests" });
    const cancel: Event = { op: "task.update", task: t, state: "cancelled", round: 1, note: "no" };
    const saw = seenNow(t);
    await give(t, "bob");
    expect(refusal(await raw("rev", { ...cancel, seen: saw }))).toMatch(/is with bob since/);
    expect(refusal(await send("rev", cancel))).toBeUndefined();
    expect(task(t)).toMatchObject({ state: "done", cancelled: true });
  });

  test("a new session of the same owner doesn't stop its reviewer", async () => {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    const saw = seenNow(t);
    await hold("ann", t, a, "ann-second");
    expect(refusal(await raw("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: HEAD, seen: saw }))).toBeUndefined();
    expect(task(t).state).toBe("done");
  });

  test("a claim sent again after the task changed hands and came free doesn't take it", async () => {
    await on();
    const t = await add();
    const claim: Event = { op: "task.claim", task: t, hold: "ann-claims", seen: seenNow(t) };
    expect(refusal(await raw("ann", claim))).toBeUndefined();
    await give(t, "bob");
    await send("owl", { op: "task.update", task: t, owner: null });
    const again = await raw("ann", claim);
    expect(refusal(again)).toBe(`T${t} is with nobody now: look at it again before you change it`);
    expect(refusal(await raw("ann", { op: "task.claim", task: t, hold: "ann-again" }))).toBeDefined();
    expect(task(t).owner).toBeUndefined();
    expect(refusal(await send("ann", { ...claim, seen: seenNow(t) }))).toBeUndefined();
  });

  test("a claim from before numbering was turned off and on again doesn't take a free task", async () => {
    const early = await add();
    const from = await on();
    const late = await add();
    const claims = [early, late].map((t) => ({ op: "task.claim" as const, task: t, hold: "ann-claims", seen: seenNow(t) }));
    expect(claims.map((c) => c.seen)).toEqual([from, late]);
    for (const claim of claims) {
      expect(refusal(await raw("ann", claim))).toBeUndefined();
      await give(claim.task, "bob");
      await send("owl", { op: "task.update", task: claim.task, owner: null });
    }
    await send("jon", { op: "numbered.set", on: false });
    await on();
    for (const claim of claims) {
      expect(refusal(await raw("ann", claim))).toBe(`T${claim.task} is with nobody now: look at it again before you change it`);
      expect(task(claim.task).owner).toBeUndefined();
      expect(refusal(await send("ann", { op: "task.claim", task: claim.task, hold: "ann-fresh" }))).toBeUndefined();
      expect(task(claim.task).owner).toBe("ann");
    }
  });

  test("work on a free task doesn't count for the next time it is free", async () => {
    await on();
    const t = await add("ann");
    await send("owl", { op: "task.update", task: t, owner: null });
    const saw = seenNow(t);
    await give(t, "bob");
    await send("owl", { op: "task.update", task: t, owner: null });
    expect(refusal(await raw("owl", { op: "task.update", task: t, title: "Late", seen: saw }))).toMatch(/is with nobody now/);
    expect(refusal(await send("owl", { op: "task.update", task: t, title: "Fresh" }))).toBeUndefined();
  });
});

describe("whose activity counts", () => {
  const wait = (id: number, n: number) => send("ann", { op: "task.wait", task: id, reason: "a build", on: n });
  const backWithAnn = async () => {
    await on();
    const t = await add("ann");
    const old = await hold("ann", t, t, "ann-first");
    await give(t, "bob");
    const now = await hold("ann", t, await give(t, "ann"), "ann-second");
    await send("ann", { op: "task.update", task: t, state: "doing", on: now });
    return { t, old, now };
  };

  const STALE: { name: string; send: (t: number, old: number) => Promise<number> }[] = [
    { name: "a note with an old number", send: (t, old) => raw("ann", { op: "task.update", task: t, note: "old session", on: old }) },
    { name: "a note with no number", send: (t) => raw("ann", { op: "task.update", task: t, note: "old session" }) },
    { name: "a snapshot of work left behind", send: (t, old) => raw("ann", { op: "task.snapshot", task: t, ...facts("/w/ann-first"), on: old }) },
    { name: "a message in the task's thread", send: (t) => say("ann", t) },
    { name: "a message with an old number", send: (t, old) => say("ann", t, old) },
  ];
  for (const stale of STALE) {
    test(`${stale.name} is kept, but doesn't count as the new session's progress`, async () => {
      const { t, old } = await backWithAnn();
      const clock = task(t).clock;
      expect(refusal(await stale.send(t, old))).toBeUndefined();
      expect(task(t).clock).toEqual(clock);
    });

    test(`${stale.name} is kept, but doesn't end the new session's wait`, async () => {
      const { t, old, now } = await backWithAnn();
      const w = await wait(t, now);
      const clock = task(t).clock;
      expect(refusal(await stale.send(t, old))).toBeUndefined();
      expect(task(t).wait?.seq).toBe(w);
      expect(task(t).clock).toEqual(clock);
    });
  }

  test("the current session's own note still ends its wait and counts", async () => {
    const { t, now } = await backWithAnn();
    const n = await send("ann", { op: "task.update", task: t, note: "still here", on: now });
    expect(task(t).clock?.seq).toBe(n);
    await wait(t, now);
    await send("ann", { op: "task.update", task: t, note: "the build is done", on: now });
    expect(task(t).wait).toBeUndefined();
  });

  test("a message from the session that holds the task ends its wait and counts", async () => {
    const { t, now } = await backWithAnn();
    const n = await say("ann", t, now);
    expect(task(t).clock?.seq).toBe(n);
    await wait(t, now);
    await say("ann", t, now);
    expect(task(t).wait).toBeUndefined();
  });

  test("a person who holds a task counts without a number", async () => {
    await on();
    const t = await add("jon");
    await send("jon", { op: "task.update", task: t, state: "doing" });
    await send("jon", { op: "task.wait", task: t, reason: "a call" });
    await say("jon", t);
    expect(task(t).wait).toBeUndefined();
  });

  test("while numbering is off, any note or message of the owner ends its wait, as today", async () => {
    for (const act of [(t: number) => raw("ann", { op: "task.update", task: t, note: "n", on: 1 }), (t: number) => say("ann", t)]) {
      const t = await add("ann");
      await send("ann", { op: "task.update", task: t, state: "doing" });
      await send("ann", { op: "task.wait", task: t, reason: "a build" });
      expect(task(t).wait).toBeDefined();
      const at = await act(t);
      expect(task(t).wait).toBeUndefined();
      expect(task(t).clock?.seq).toBe(at);
    }
  });
});

describe("who may do what", () => {
  test("an agent claims a free task and can't take one through an update", async () => {
    await on();
    const t = await add();
    const self = await send("ann", { op: "task.update", task: t, owner: "ann" });
    expect(refusal(self)).toBe(`T${t} has no owner: claim it first`);
    const work = await send("ann", { op: "task.update", task: t, state: "doing" });
    expect(refusal(work)).toBe(`T${t} has no owner: claim it first`);
    const c = await send("ann", { op: "task.claim", task: t, hold: "claimhold", place: placeOn("laptop", "/w/c") });
    expect(task(t)).toMatchObject({ state: "doing", owner: "ann", assigned: { seq: c, since: c, hold: "claimhold" } });
    const second = await send("ann", { op: "task.claim", task: t, hold: "otherhold" });
    expect(refusal(second)).toBeDefined();
    const taken = await send("bob", { op: "task.claim", task: t, hold: "bobs-hold" });
    expect(refusal(taken)).toBe(`T${t} is owned by ann`);
    const off = await send("ann", { op: "task.update", task: t, owner: "bob", on: c });
    expect(refusal(off)).toBe(`only the lead or a person gives T${t} to bob`);
    await send("ann", { op: "task.update", task: t, owner: null, on: c });
    expect(task(t).owner).toBeUndefined();
    expect(task(t).assigned).toBeUndefined();
  });

  test("the lead directs any task, but needs the number for one it holds itself", async () => {
    await on();
    const theirs = await add("ann");
    expect(refusal(await send("owl", { op: "task.update", task: theirs, title: "Renamed" }))).toBeUndefined();
    const own = await add("owl");
    expect(refusal(await send("owl", { op: "task.update", task: own, state: "doing" }))).toBeDefined();
    const h = await hold("owl", own, own);
    expect(refusal(await send("owl", { op: "task.update", task: own, state: "doing", on: h }))).toBeUndefined();
  });

  test("a lead that gave its task away can't move it with work from when it held it", async () => {
    await on();
    const t = await add("owl");
    const h = await hold("owl", t, t);
    const g = await send("owl", { op: "task.update", task: t, owner: "bob", on: h });
    expect(refusal(g)).toBeUndefined();
    const late = await send("owl", { op: "task.update", task: t, state: "review", at: HEAD, on: h });
    expect(refusal(late)).toBe(`T${t} is with bob since #${g}`);
    expect(refusal(await send("owl", { op: "task.update", task: t, title: "Renamed" }))).toBeUndefined();
  });

  test("a person is never asked for a number", async () => {
    await on();
    const t = await add("ann");
    expect(refusal(await send("jon", { op: "task.update", task: t, state: "review" }))).toBeUndefined();
    expect(refusal(await send("jon", { op: "task.update", task: t, owner: "jon" }))).toBeUndefined();
    expect(refusal(await send("jon", { op: "task.update", task: t, state: "doing" }))).toBeUndefined();
  });

  test("another agent changes nothing, and a reviewer's verdict carries nothing else", async () => {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    expect(refusal(await send("bob", { op: "task.update", task: t, proof: { url: "https://example.com/p" } }))).toBe(`T${t} is with ann since #${t}`);
    const mixed = await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: HEAD, title: "Mine" });
    expect(refusal(mixed)).toBeDefined();
    expect(task(t)).toMatchObject({ state: "review", title: "Work" });
    await send("rev", { op: "task.update", task: t, state: "doing", verdict: "rejected", round: 1, at: HEAD, note: "tests" });
    expect(task(t).state).toBe("doing");
  });
});

test("the new events and fields are checked before they reach the fold", () => {
  const base = { v: 1 as const, id: "x", from: "ann", kind: "event" as const, body: "", ts: 1, sig: "s", pk: "p" };
  const ok = (ev: Record<string, unknown>) => wellFormed({ ...base, ev });
  const place = placeOn("laptop", "/w/a");
  expect(ok({ op: "task.hold", task: 1, on: 1, hold: "abcdefgh", place })).toBe(true);
  expect(ok({ op: "task.hold", task: 1, on: 1, hold: "abcdefgh" })).toBe(true);
  for (const bad of [
    { on: "1" },
    { on: -1 },
    { hold: "short" },
    { hold: "has space" },
    { place: { ...place, path: "w/a" } },
    { place: { ...place, head: "abc" } },
    { place: { ...place, extra: 1 } },
    { place: { ...place, computer: "" } },
  ])
    expect([bad, ok({ op: "task.hold", task: 1, on: 1, hold: "abcdefgh", place, ...bad })]).toEqual([bad, false]);
  expect(ok({ op: "numbered.set", on: "yes" })).toBe(false);
  expect(ok({ op: "task.update", task: 1, note: "n", on: 1.5 })).toBe(false);
  expect(ok({ op: "task.claim", task: 1, hold: "x" })).toBe(false);
  for (const ev of [
    { op: "task.update", note: "n" },
    { op: "task.claim" },
    { op: "task.first" },
    { op: "task.delete" },
    { op: "task.wait", reason: "a build" },
    { op: "task.wait.end" },
    { op: "task.landed", step: "s1" },
    { op: "task.steps", edit: { kind: "remove", id: "s1" } },
  ])
    for (const field of ["on", "seen"]) {
      expect([ev.op, ok({ ...ev, task: 1, [field]: 3 })]).toEqual([ev.op, true]);
      expect([ev.op, field, ok({ ...ev, task: 1, [field]: "3" })]).toEqual([ev.op, field, false]);
    }
  for (const ev of [{ op: "task.delete" }, { op: "task.update", state: "cancelled" }]) {
    expect(ok({ ...ev, task: 1, step: "s2" })).toBe(true);
    for (const step of ["2", "s0", "", 2]) expect([ev.op, step, ok({ ...ev, task: 1, step })]).toEqual([ev.op, step, false]);
  }
  expect(ok({ op: "task.delete", task: 1, round: 2, at: HEAD })).toBe(true);
  for (const bad of [{ round: 0 }, { round: "2" }, { at: " " }, { at: "a\nb" }, { at: 3 }]) expect([bad, ok({ op: "task.delete", task: 1, ...bad })]).toEqual([bad, false]);
});

describe("a person's decision", () => {
  const decision = async (ev: Event, seen?: number): Promise<number> => raw("jon", (seen === undefined ? ev : { ...ev, seen }) as Event);
  const approve = (id: number, round: number, at: string): Event => ({ op: "task.update", task: id, state: "done", verdict: "approved", round, at });
  const sendBack = (id: number, round: number, at: string): Event => ({ op: "task.update", task: id, state: "doing", verdict: "rejected", round, at, note: "no" });
  const inReview = async (): Promise<{ t: number; seen: number }> => {
    await on();
    const t = await add("ann");
    const a = await hold("ann", t, t);
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: a });
    return { t, seen: seenNow(t) };
  };

  test("a late tap on another agent's work or commit changes nothing, and one after a fresh look counts", async () => {
    const { t, seen } = await inReview();
    await give(t, "bob");
    const b = await hold("bob", t, seenNow(t));
    await send("bob", { op: "task.update", task: t, state: "review", at: NEXT, on: b });
    const before = task(t);
    const now = `T${t} is with bob since #${seenNow(t)}, with round 2 open at ${NEXT}: nothing changed, look at it again and decide`;
    expect(refusal(await decision(approve(t, 1, HEAD), seen))).toBe(now);
    expect(refusal(await decision(sendBack(t, 1, HEAD), seen))).toBe(now);
    expect(refusal(await decision(approve(t, 1, HEAD), seenNow(t)))).toBe(now);
    expect(refusal(await decision(approve(t, 2, HEAD), seenNow(t)))).toBe(now);
    expect(refusal(await decision(approve(t, 2, NEXT), seen))).toBe(now);
    expect(task(t)).toEqual(before);
    expect(refusal(await decision(approve(t, 2, NEXT), seenNow(t)))).toBeUndefined();
    expect(task(t)).toMatchObject({ state: "done", approvedBy: "jon" });
  });

  test("a second round on the same commit needs its own look", async () => {
    const { t, seen } = await inReview();
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, on: task(t).assigned!.seq });
    expect(refusal(await decision(approve(t, 1, HEAD), seen))).toContain(`round 2 open at ${HEAD}`);
    expect(refusal(await decision({ op: "task.update", task: t, state: "cancelled", round: 1, at: HEAD }, seen))).toContain(`round 2 open at ${HEAD}`);
    expect(refusal(await decision(approve(t, 2, HEAD), seen))).toBeUndefined();
  });

  test("a screen that sends no assignment is refused for every way to end a task", async () => {
    const { t, seen } = await inReview();
    const round = { round: 1, at: HEAD };
    const ways: Event[] = [
      approve(t, 1, HEAD),
      sendBack(t, 1, HEAD),
      { op: "task.update", task: t, state: "done", ...round },
      { op: "task.update", task: t, state: "landing", ...round },
      { op: "task.update", task: t, state: "cancelled", ...round },
      { op: "task.update", task: t, state: "done", close: "not needed", ...round },
      { op: "task.delete", task: t, ...round },
      { op: "task.landed", task: t, artifact: { kind: "run", id: "run-1" } },
    ];
    for (const way of ways) expect([way, refusal(await decision(way))]).toEqual([way, `T${t} is with ann since #${seen}, with round 1 open at ${HEAD}: nothing changed, look at it again and decide`]);
    expect(task(t).state).toBe("review");
    expect(refusal(await decision({ op: "task.update", task: t, state: "done" }, seen))).toBeDefined();
    expect(refusal(await decision({ op: "task.update", task: t, state: "done", round: 1 }, seen))).toBeDefined();
  });

  test("after a fresh look the person's word stands against the reviewer's", async () => {
    const { t, seen } = await inReview();
    await send("rev", { op: "task.update", task: t, state: "doing", verdict: "rejected", round: 1, at: HEAD, note: "tests" });
    expect(refusal(await decision(approve(t, 1, HEAD), seen))).toBe(`T${t} is with ann since #${seen}: nothing changed, look at it again and decide`);
    expect(refusal(await decision({ op: "task.update", task: t, state: "done" }, seen))).toBeUndefined();
    expect(task(t)).toMatchObject({ state: "done", approvedBy: "jon" });
  });

  test("deleting names the round on the screen, and after a fresh look the task is gone", async () => {
    const { t, seen } = await inReview();
    await send("ann", { op: "task.update", task: t, state: "review", at: NEXT, on: task(t).assigned!.seq });
    const now = `T${t} is with ann since #${seen}, with round 2 open at ${NEXT}: nothing changed, look at it again and decide`;
    for (const at of [{}, { round: 1, at: HEAD }, { round: 2 }, { round: 2, at: HEAD }]) expect([at, refusal(await decision({ op: "task.delete", task: t, ...at }, seen))]).toEqual([at, now]);
    expect(refusal(await decision({ op: "task.delete", task: t, round: 2, at: NEXT }, seen))).toBeUndefined();
    expect(state().tasks.has(t)).toBe(false);
  });

  test("a task that was never reviewed is tied to its assignment too", async () => {
    await on();
    const t = await send("owl", { op: "task.add", title: "Work", owner: "ann" });
    const seen = seenNow(t);
    await give(t, "bob");
    expect(refusal(await decision({ op: "task.update", task: t, state: "done" }, seen))).toBe(`T${t} is with bob since #${seenNow(t)}: nothing changed, look at it again and decide`);
    expect(refusal(await decision({ op: "task.update", task: t, state: "cancelled" }, seenNow(t)))).toBeUndefined();
    expect(task(t)).toMatchObject({ state: "done", cancelled: true });
  });

  describe("on a task that lands in steps and was never in review", () => {
    const head = (id: number, sha: string, open = true, number = 7, branch = `T${id}-ship`): Promise<number> =>
      send("jon", { op: "github", items: [{ event: "pull_request", repo: "o/r", number, state: open ? "open" : "closed", merged: false, branch, sha, at: clock + seq }] });
    const landing = async (): Promise<number> => {
      await send("jon", { op: "repos.set", repos: ["o/r"] });
      await send("jon", { op: "branch.prefix.set", prefix: "T" });
      await on();
      return send("owl", { op: "task.add", title: "Ship", owner: "ann", then: "merge" });
    };
    const yes = (id: number, at?: string): Event => ({ op: "task.update", task: id, state: "done", verdict: "approved", ...(at ? { at } : {}) });

    test("a first approval counts only for the commit the person saw", async () => {
      const t = await landing();
      await head(t, HEAD);
      await head(t, NEXT);
      const before = task(t);
      const now = `T${t} is with ann since #${seenNow(t)}, with its pull request at ${NEXT}: nothing changed, look at it again and decide`;
      for (const at of [undefined, HEAD]) expect([at, refusal(await decision(yes(t, at), seenNow(t)))]).toEqual([at, now]);
      expect(task(t)).toEqual(before);
      expect(refusal(await decision(yes(t, NEXT), seenNow(t)))).toBeUndefined();
      expect(task(t)).toMatchObject({ state: "landing", approvedBy: undefined });
      expect(task(t).rounds).toMatchObject([{ n: 1, at: NEXT, result: { kind: "approved", by: "jon" } }]);
    });

    test("without a known commit it takes a round first, or the commit in the person's own words", async () => {
      const t = await landing();
      const first = `T${t} lands in steps and no commit is known for it: nothing changed, open a review round at the commit first`;
      expect(refusal(await decision(yes(t), seenNow(t)))).toBe(first);
      await head(t, HEAD, false);
      expect(refusal(await decision(yes(t), seenNow(t)))).toBe(first);
      expect(refusal(await decision(yes(t, HEAD), seenNow(t)))).toBeUndefined();
      expect(task(t).rounds).toMatchObject([{ n: 1, at: HEAD, result: { kind: "approved" } }]);
    });

    test("a pull request closed long ago changes nothing, also where the history was cut", async () => {
      const t = await landing();
      const seen = seenNow(t);
      await head(t, "c".repeat(40), false);
      await send("ann", { op: "task.update", task: t, proof: { url: "https://github.com/o/r/pull/8" }, on: t });
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await head(t, NEXT, true, 8, "elsewhere");
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: t, note: "nice" });
      const old = await decision(yes(t, HEAD), seen);
      const good = await decision(yes(t, NEXT), seen);
      let base: FoldBase | undefined;
      fold(log.slice(0, cut), roster, clock + cut, undefined, undefined, undefined, (b) => (base = JSON.parse(JSON.stringify(b)) as FoldBase));
      expect(base?.github?.prs.map((p) => p.number)).toEqual([7, 8]);
      for (const from of [undefined, base]) {
        const now = fold(log, roster, clock + seq, undefined, undefined, from);
        expect(now.rejected.get(old)).toContain(`with its pull request at ${NEXT}`);
        expect(now.rejected.get(good)).toBeUndefined();
        expect(now.tasks.get(t)!.rounds).toMatchObject([{ n: 1, at: NEXT }]);
      }
    });

    test.each(["before", "after"])("a task closed long ago and opened again still knows its pull request, with numbering on %s the cut", async (when) => {
      await send("jon", { op: "repos.set", repos: ["o/r"] });
      await send("jon", { op: "branch.prefix.set", prefix: "T" });
      if (when === "before") await on();
      const other = await add("ann");
      const t = await send("owl", { op: "task.add", title: "Ship", owner: "ann", then: "merge" });
      await head(t, NEXT, true, 8, "elsewhere");
      await send("ann", { op: "task.update", task: t, proof: { url: "https://github.com/o/r/pull/8" }, on: t });
      await send("jon", { op: "task.update", task: t, state: "done", close: "later" });
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      if (when === "after") await on();
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      await send("jon", { op: "task.update", task: t, state: "doing" });
      const seen = seenBy(fold(log, roster, clock + seq).numbered!, fold(log, roster, clock + seq).tasks.get(t)!);
      const old = await decision(yes(t, HEAD), seen);
      const good = await decision(yes(t, NEXT), seen);
      let base: FoldBase | undefined;
      fold(log.slice(0, cut), roster, clock + cut, undefined, undefined, undefined, (b) => (base = JSON.parse(JSON.stringify(b)) as FoldBase));
      expect(base?.tasks.find((x) => x.id === t)).toMatchObject({ state: "done", notes: [] });
      for (const from of [undefined, base]) {
        const now = fold(log, roster, clock + seq, undefined, undefined, from);
        expect(now.rejected.get(old)).toContain(`with its pull request at ${NEXT}`);
        expect(now.rejected.get(good)).toBeUndefined();
        expect(now.tasks.get(t)!.rounds).toMatchObject([{ n: 1, at: NEXT }]);
      }
    });

    const bothWays = (cut: number) => {
      let base: FoldBase | undefined;
      fold(log.slice(0, cut), roster, clock + cut, undefined, undefined, undefined, (b) => (base = JSON.parse(JSON.stringify(b)) as FoldBase));
      return [undefined, base].map((from) => fold(log, roster, clock + seq, undefined, undefined, from));
    };

    test("a task closed without steps knows its pull request when steps come after the cut", async () => {
      await send("jon", { op: "repos.set", repos: ["o/r"] });
      await send("jon", { op: "branch.prefix.set", prefix: "T" });
      const other = await add("ann");
      const t = await send("owl", { op: "task.add", title: "Ship", owner: "ann" });
      await head(t, NEXT, true, 8, "elsewhere");
      await send("ann", { op: "task.update", task: t, proof: { url: "https://github.com/o/r/pull/8" }, on: t });
      await send("jon", { op: "task.update", task: t, state: "done", close: "later" });
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      await send("jon", { op: "task.update", task: t, state: "doing" });
      await send("jon", { op: "task.update", task: t, then: "merge" });
      await on();
      const { numbered, tasks } = fold(log, roster, clock + seq);
      const seen = seenBy(numbered!, tasks.get(t)!);
      const old = await decision(yes(t, HEAD), seen);
      const good = await decision(yes(t, NEXT), seen);
      for (const now of bothWays(cut)) {
        expect(now.rejected.get(old)).toContain(`with its pull request at ${NEXT}`);
        expect(now.rejected.get(good)).toBeUndefined();
      }
    });

    test.each(["merged", "closed"])("a late report doesn't open a pull request again that %s long ago", async (end) => {
      const t = await landing();
      const other = await add("ann");
      const report = (state: "open" | "closed", sha: string, happened: number, number = 7) =>
        send("jon", {
          op: "github",
          items: [{ event: "pull_request", repo: "o/r", number, state, merged: state === "closed" && end === "merged", branch: `T${t}-ship`, sha, at: clock + seq, happened }],
        });
      const start = clock;
      await report("open", HEAD, start);
      await report("closed", HEAD, start + 2000);
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      await report("open", NEXT, start + 1000);
      const good = await decision(yes(t, HEAD), seenNow(t));
      for (const now of bothWays(cut)) {
        expect(now.rejected.get(good)).toBeUndefined();
        expect(now.tasks.get(t)!.rounds).toMatchObject([{ n: 1, at: HEAD }]);
      }
    });

    test("a pull request closed long ago and opened again is the one it was", async () => {
      const t = await landing();
      const other = await add("ann");
      await head(t, HEAD, false);
      const first = log.length;
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      await head(t, NEXT);
      const [whole, resumed] = bothWays(cut);
      expect(whole!.github.prs.get("o/r#7")).toMatchObject({ state: "open", seq: log[first - 1]!.seq });
      expect(resumed!.github.prs.get("o/r#7")).toEqual(whole!.github.prs.get("o/r#7")!);
    });

    test("a pull request that opens again long after it closed, at the commit it had, takes no approval back", async () => {
      const t = await landing();
      const other = await add("ann");
      await head(t, NEXT, false);
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      const good = await decision(yes(t, HEAD), seenNow(t));
      await head(t, NEXT);
      for (const now of bothWays(cut)) {
        expect(now.rejected.get(good)).toBeUndefined();
        expect(now.tasks.get(t)!.state).toBe("landing");
      }
    });

    test.each(["branch", "sha"] as const)("a pull request that opens again in a report without its %s still counts for its task", async (left) => {
      const t = await landing();
      const other = await add("ann");
      await head(t, NEXT, false);
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      const known = left === "branch" ? { sha: NEXT } : { branch: `T${t}-ship` };
      await send("jon", { op: "github", items: [{ event: "pull_request", repo: "o/r", number: 7, state: "open", merged: false, at: clock + seq, ...known }] });
      const old = await decision(yes(t, HEAD), seenNow(t));
      for (const now of bothWays(cut)) expect(now.rejected.get(old)).toContain(`with its pull request at ${NEXT}`);
    });

    test("a live task keeps its merged pull request, and a task closed long ago only the fact that it merged", async () => {
      const merged = (id: number, number: number) =>
        send("jon", { op: "github", items: [{ event: "pull_request", repo: "o/r", number, state: "closed", merged: true, branch: `T${id}-ship`, sha: HEAD, at: clock + seq }] });
      const t = await landing();
      const other = await add("ann");
      const closed = await add("ann");
      await merged(t, 7);
      await merged(closed, 8);
      await decision({ op: "task.update", task: closed, state: "done", close: "later" }, seenNow(closed));
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      await send("jon", { op: "task.update", task: t, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      const [whole, resumed] = bothWays(cut);
      expect(resumed!.github.prs.get("o/r#7")).toEqual(whole!.github.prs.get("o/r#7")!);
      expect(resumed!.github.prs.has("o/r#8")).toBe(false);
      expect(resumed!.github.mergedBefore).toEqual(new Set(["o/r#8"]));
    });

    test("a pull request older than the task isn't its own after the cut either", async () => {
      await send("jon", { op: "repos.set", repos: ["o/r"] });
      await send("jon", { op: "branch.prefix.set", prefix: "T" });
      await on();
      const mine = seq + 3;
      await head(mine, HEAD);
      await head(mine, HEAD, false);
      const t = await send("owl", { op: "task.add", title: "Ship", owner: "ann", then: "merge" });
      expect(t).toBe(mine);
      const other = await add("ann");
      clock += GITHUB_CLOSED_KEEP_MS * 2;
      await send("jon", { op: "task.update", task: other, note: "nice" });
      const cut = log.length;
      while (log.length < 2 * cut) await send("jon", { op: "task.update", task: other, note: "nice" });
      await head(t, NEXT);
      const good = await decision(yes(t, HEAD), seenNow(t));
      for (const now of bothWays(cut)) expect(now.rejected.get(good)).toBeUndefined();
    });

    test("with two open pull requests the person names the commit", async () => {
      const t = await landing();
      await head(t, NEXT);
      await head(t, HEAD, true, 8, `T${t}-more`);
      const both = `T${t} is with ann since #${seenNow(t)}, with open pull requests at ${HEAD} and ${NEXT}: nothing changed, name the commit you approve`;
      for (const at of [undefined, "c".repeat(40)]) expect([at, refusal(await decision(yes(t, at), seenNow(t)))]).toEqual([at, both]);
      expect(refusal(await decision(yes(t, HEAD), seenNow(t)))).toBeUndefined();
    });

    test("while numbering is off the approval still takes the commit of the pull request", async () => {
      const t = await landing();
      await send("jon", { op: "numbered.set", on: false });
      await head(t, NEXT);
      expect(refusal(await decision(yes(t)))).toBeUndefined();
      expect(task(t).rounds).toMatchObject([{ n: 1, at: NEXT }]);
    });
  });

  test("what doesn't end or judge the work needs no fresh look, and neither does anything while numbering is off", async () => {
    const { t } = await inReview();
    for (const ev of [
      { op: "task.update", task: t, note: "nice" },
      { op: "task.update", task: t, title: "Better" },
      { op: "task.update", task: t, owner: "bob" },
      { op: "task.update", task: t, state: "todo" },
    ] satisfies Event[])
      expect([ev, refusal(await decision(ev))]).toEqual([ev, undefined]);
    await send("jon", { op: "numbered.set", on: false });
    expect(refusal(await decision({ op: "task.update", task: t, state: "done" }))).toBeUndefined();
  });
});

describe("ending a task counts for the landing step its sender saw", () => {
  const ENDINGS: { name: string; ev: (id: number) => Event }[] = [
    { name: "done", ev: (id) => ({ op: "task.update", task: id, state: "done" }) },
    { name: "cancel", ev: (id) => ({ op: "task.update", task: id, state: "cancelled", note: "no" }) },
    { name: "close", ev: (id) => ({ op: "task.update", task: id, state: "done", close: "not needed" }) },
    { name: "delete", ev: (id) => ({ op: "task.delete", task: id }) },
  ];
  const steps = [
    { words: "merge", by: "rev" },
    { words: "release", by: "rev" },
  ];
  async function landing(): Promise<number> {
    const t = await send("owl", { op: "task.add", title: "Work", owner: "ann", review: "rev", steps });
    const h = task(t).assigned ? await hold("ann", t, t) : undefined;
    await send("ann", { op: "task.update", task: t, state: "review", at: HEAD, ...(h ? { on: h } : {}) });
    await send("rev", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: HEAD });
    expect(landingStep(task(t))?.id).toBe("s1");
    return t;
  }
  const endFirst = async (t: number) => expect(refusal(await send("rev", { op: "task.landed", task: t, step: "s1" }))).toBeUndefined();

  for (const from of ["jon", "owl"])
    for (const { name, ev } of ENDINGS)
      test(`${name} by ${from === "jon" ? "a person" : "the lead"}: refused when another step is open by then, and judged as before after a fresh look`, async () => {
        await on();
        const t = await landing();
        const seen = seenNow(t);
        await endFirst(t);
        const before = task(t);
        expect(refusal(await raw(from, { ...ev(t), seen, step: "s1" } as Event))).toBe(`T${t} is at step s2 “release” now, not at s1: nothing changed, look at it again and decide`);
        expect(refusal(await raw(from, { ...ev(t), seen } as Event))).toBe(
          `T${t} is at step s2 “release” now, and this command names no step: nothing changed. Look at it again and decide, and update Kiwi there if this comes back`,
        );
        expect(task(t)).toEqual(before);
        const fresh = refusal(await raw(from, { ...ev(t), seen, step: "s2" } as Event));
        if (name === "done") expect(fresh).toMatch(/lands by its step|needs review by rev/);
        else expect([fresh, state().tasks.get(t)?.state]).toEqual([undefined, name === "delete" ? undefined : "done"]);
      });

  test("the owner's own late cancel is refused too", async () => {
    await on();
    const t = await landing();
    const cancel = { op: "task.update", task: t, state: "cancelled", note: "no", on: task(t).assigned!.seq } as const;
    await endFirst(t);
    expect(refusal(await raw("ann", { ...cancel, step: "s1" }))).toContain("is at step s2 “release” now, not at s1");
    expect(refusal(await raw("ann", { ...cancel, step: "s2" }))).toBeUndefined();
  });

  test("a task that left landing since is refused, and one that isn't landing names no step", async () => {
    await on();
    const t = await landing();
    await send("jon", { op: "task.update", task: t, state: "doing" });
    const seen = seenNow(t);
    const cancel = { op: "task.update", task: t, state: "cancelled", note: "no", seen } as const;
    expect(refusal(await raw("jon", { ...cancel, step: "s1" }))).toBe(`T${t} was at step s1 and has no step open now: nothing changed, look at it again and decide`);
    expect(refusal(await raw("jon", cancel))).toBeUndefined();
    expect(task(t)).toMatchObject({ state: "done", cancelled: true });
  });

  test("with numbering off a step on the event changes nothing", async () => {
    for (const { ev } of ENDINGS.filter((e) => e.name !== "done"))
      for (const step of [{}, { step: "s1" }]) {
        const t = await landing();
        await endFirst(t);
        expect(refusal(await raw("jon", { ...ev(t), ...step } as Event))).toBeUndefined();
        expect(state().tasks.get(t)?.state).not.toBe("landing");
      }
  });
});
