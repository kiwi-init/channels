import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { wellFormed } from "@kiwi/core/protocol-checks.ts";
import { formatSpec, formatSpecs, planningText } from "@kiwi/core/spec-lines.ts";
import { describeEvent, formatStatus } from "@kiwi/core/format.ts";
import {
  changedSinceApproval,
  doneWhen,
  fold,
  freeAgents,
  specLease,
  specQueue,
  specStage,
  specTitle,
  taskSpecRefusal,
  tickDoneWhen,
  type ChannelState,
  type FoldBase,
  type Roster,
} from "@kiwi/core/state.ts";
import { firstPrompt, nextWork, step, workName, workOver } from "../src/loop/work.ts";

const T0 = 1_700_000_000_000;
const ids: Record<string, Identity> = {};
let roster: Roster;

type Draft = Omit<Message, "seq" | "rts" | "sigOk" | "v" | "id" | "ts" | "pk" | "sig">;

async function signedLog(drafts: Draft[]): Promise<Message[]> {
  const out: Message[] = [];
  for (const [i, d] of drafts.entries()) {
    const ts = T0 + i * 1_000;
    const p = await sign(ids[d.from]!, { v: 1 as const, id: crypto.randomUUID(), ts, ...d });
    out.push({ ...p, seq: i + 1, rts: ts, sigOk: await verify(p) } as Message);
  }
  return out;
}

const say = (from: string, body: string, re?: number): Draft => ({ from, kind: "msg", body, ...(re ? { re: [re] } : {}) });
const ev = (from: string, e: Event, re?: number): Draft => ({ from, kind: "event", body: "", ev: e, ...(re ? { re: [re] } : {}) });
const write = (from: string, ask: number, text: string) => ev(from, { op: "spec.set", ask, text });
const approve = (from: string, ask: number, v: number) => ev(from, { op: "spec.approve", ask, v });
const judge = (from: string, ask: number, verdict: "accepted" | "back" | "dropped", note?: string) => ev(from, { op: "spec.result", ask, verdict, ...(note ? { note } : {}) });
const add = (from: string, title: string, re: number) => ev(from, { op: "task.add", title }, re);
const claim = (from: string, task: number) => ev(from, { op: "task.claim", task });
const done = (from: string, task: number) => ev(from, { op: "task.update", task, state: "done" });
const lease = (from: string, name: string) => ev(from, { op: "lease.take", name, ttl: 1800 });
const only = (from: string, on: boolean) => ev(from, { op: "specs.only.set", on });
const follow = (from: string, title: string, parent: number) => ev(from, { op: "task.add", title, from: parent });

const tickBox = (text: string, words: string): string => {
  const r = tickDoneWhen(text, words);
  if ("why" in r) throw new Error(r.why);
  return r.text;
};

const SPEC = ["# Export annotations as CSV", "", "## Done when", "- [ ] PR merged with ci-ok", "- [ ] Ana OKs a sample file", "", "## Out", "- batch export"].join("\n");

beforeAll(async () => {
  for (const n of ["jow", "ana", "bea", "lead", "dev", "ops"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jow", pk: ids.jow!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "ana", pk: ids.ana!.pk, owner: false, at: 0, active: true, kind: "human" },
    { name: "bea", pk: ids.bea!.pk, owner: false, at: 0, active: true, kind: "human" },
    { name: "lead", pk: ids.lead!.pk, owner: false, at: 0, active: true, kind: "agent", role: "lead" },
    { name: "dev", pk: ids.dev!.pk, owner: false, at: 0, active: true, kind: "agent" },
    { name: "ops", pk: ids.ops!.pk, owner: false, at: 0, active: true, kind: "agent" },
  ];
});

const at = (s: ChannelState, ask: number) => s.specs.get(ask)!;

describe("a spec: humans and agents write it, a person approves it", () => {
  test("an agent drafts the spec of a person's message, anyone edits it, and each edit is a new version", async () => {
    const log = await signedLog([say("ana", "can we get the labels out as a spreadsheet for Friday?"), write("lead", 1, SPEC), write("bea", 1, `${SPEC}\n- 3D`)]);
    const s = fold(log, roster, T0);
    expect(at(s, 1)).toMatchObject({ ask: 1, v: 3, by: "bea", edits: 2, editors: ["lead", "bea"], started: { seq: 2, by: "lead" } });
    expect(specTitle(at(s, 1))).toBe("Export annotations as CSV");
    expect(specStage(s, at(s, 1))).toBe("draft");
  });

  test("a spec belongs to a person's message: an agent's message has none", async () => {
    const log = await signedLog([say("dev", "I'll look at the export"), write("lead", 1, SPEC)]);
    const s = fold(log, roster, T0);
    expect(s.specs.size).toBe(0);
    expect(s.rejected.get(2)).toContain("isn't a person's message");
  });

  test("only who asked, the owner or a person who answers decisions approves, never an agent", async () => {
    const log = await signedLog([say("ana", "export please"), write("lead", 1, SPEC), approve("lead", 1, 2), approve("bea", 1, 2), approve("ana", 1, 2)]);
    const s = fold(log, roster, T0);
    expect(s.rejected.get(3)).toContain("only the person who asked");
    expect(s.rejected.get(4)).toContain("only the person who asked");
    expect(at(s, 1).approved).toMatchObject({ seq: 5, by: "ana", v: 2, text: SPEC });
    const powered = fold(
      log.slice(0, 4),
      roster.map((r) => (r.name === "bea" ? { ...r, answersDecisions: true } : r)),
      T0,
    );
    expect(powered.rejected.get(4)).toBeUndefined();
    expect(powered.specs.get(1)?.approved?.by).toBe("bea");
  });

  test("an approval binds to the version its person read: an edit in between refuses it", async () => {
    const log = await signedLog([say("ana", "export please"), write("lead", 1, SPEC), write("dev", 1, `${SPEC}\n- and PDFs`), approve("ana", 1, 2)]);
    const s = fold(log, roster, T0);
    expect(s.rejected.get(4)).toContain("changed since that version");
    expect(at(s, 1).approved).toBeUndefined();
  });

  test("the events are well formed only with their fields, and a send back needs its note", () => {
    const p = { v: 1, id: "x", from: "ana", kind: "event", body: "", ts: T0 };
    expect(wellFormed({ ...p, ev: { op: "spec.set", ask: 1, text: SPEC } })).toBe(true);
    expect(wellFormed({ ...p, ev: { op: "spec.set", ask: 1, text: "   " } })).toBe(false);
    expect(wellFormed({ ...p, ev: { op: "spec.set", ask: 1, text: "a".repeat(20_001) } })).toBe(false);
    expect(wellFormed({ ...p, ev: { op: "spec.set", ask: 1, text: SPEC, v: 2 } })).toBe(true);
    for (const v of [0, -1, 1.5, "2"]) expect(wellFormed({ ...p, ev: { op: "spec.set", ask: 1, text: SPEC, v } })).toBe(false);
    expect(wellFormed({ ...p, ev: { op: "spec.approve", ask: 1, v: 0 } })).toBe(false);
    expect(wellFormed({ ...p, ev: { op: "spec.result", ask: 1, verdict: "back" } })).toBe(false);
    expect(wellFormed({ ...p, ev: { op: "spec.result", ask: 1, verdict: "back", note: "the dates are off" } })).toBe(true);
    expect(wellFormed({ ...p, ev: { op: "spec.result", ask: 1, verdict: "maybe" } })).toBe(false);
    expect(wellFormed({ ...p, ev: { op: "spec.result", ask: 1, verdict: "accepted", v: 2 } })).toBe(true);
    for (const v of [0, -1, 1.5, "2"]) expect(wellFormed({ ...p, ev: { op: "spec.result", ask: 1, verdict: "accepted", v } })).toBe(false);
  });
});

describe("approved, it starts by itself when an agent is free, and comes back as a result", () => {
  test("draft, queued, working, accepted: each from what happened, never typed; ticked and done, it closes by itself", async () => {
    const ticked = tickBox(tickBox(SPEC, "merged"), "sample");
    const log = await signedLog([
      say("ana", "export please"),
      write("lead", 1, SPEC),
      approve("ana", 1, 2),
      add("dev", "CSV writer", 1),
      claim("dev", 4),
      done("dev", 4),
      write("dev", 1, ticked),
      judge("ana", 1, "accepted"),
      write("dev", 1, `${ticked}\n- one more`),
    ]);
    const stage = (n: number) => {
      const s = fold(log.slice(0, n), roster, T0);
      return specStage(s, s.specs.get(1)!);
    };
    expect([2, 3, 4, 5, 6, 7, 8].map(stage)).toEqual(["draft", "queued", "working", "working", "queued", "accepted", "accepted"]);
    const s = fold(log, roster, T0);
    expect(at(s, 1).result).toMatchObject({ verdict: "accepted", auto: true, seq: 7 });
    expect(s.rejected.get(8)).toContain("accepted, so it no longer changes");
    expect(s.rejected.get(9)).toContain("accepted, so it no longer changes");
    expect(changedSinceApproval(at(s, 1))).toBe(false);
  });

  test("a tick names the version it read: a second tick from that same version is refused, its retry lands, and a write naming none still replaces the text (T1039)", async () => {
    const tick = (from: string, words: string, text: string, v: number) => ev(from, { op: "spec.set", ask: 1, text: tickBox(text, words), v });
    const log = await signedLog([
      say("ana", "export please"),
      write("lead", 1, SPEC),
      tick("dev", "merged", SPEC, 2),
      tick("ops", "sample", SPEC, 2),
      tick("ops", "sample", tickBox(SPEC, "merged"), 3),
      write("lead", 1, SPEC),
    ]);
    const raced = fold(log.slice(0, 4), roster, T0);
    expect(raced.rejected.get(4)).toBe("#1's spec changed since that version: read it again, then change it");
    expect(at(raced, 1)).toMatchObject({ text: tickBox(SPEC, "merged"), v: 3, edits: 2 });
    expect(at(fold(log.slice(0, 5), roster, T0), 1)).toMatchObject({ text: tickBox(tickBox(SPEC, "merged"), "sample"), v: 5, edits: 3 });
    expect(at(fold(log, roster, T0), 1)).toMatchObject({ text: SPEC, v: 6, edits: 4 });
  });

  test("ticking a Done when box isn't a change to the spec; any other edit after approval is, and leaves the queue", async () => {
    const log = await signedLog([
      say("ana", "export please"),
      write("lead", 1, SPEC),
      approve("ana", 1, 2),
      write("dev", 1, tickBox(SPEC, "merged")),
      write("dev", 1, `${SPEC}\n- batch export after all`),
    ]);
    const ticked = fold(log.slice(0, 4), roster, T0);
    expect(changedSinceApproval(at(ticked, 1))).toBe(false);
    expect(specQueue(ticked).map((sp) => sp.ask)).toEqual([1]);
    const drifted = fold(log, roster, T0);
    expect(changedSinceApproval(at(drifted, 1))).toBe(true);
    expect(specQueue(drifted)).toEqual([]);
    expect(formatSpec(drifted, at(drifted, 1))).toContain("approved, then changed: once its reviews pass, mark it ready (kiwi spec ready 1) so a person approves the changes");
  });

  test("sent back with a note, it waits for an agent again, and is delivered only once new work closes", async () => {
    const log = await signedLog([
      say("ana", "export please"),
      write("lead", 1, "# CSV"),
      approve("ana", 1, 2),
      add("dev", "writer", 1),
      claim("dev", 4),
      done("dev", 4),
      judge("ana", 1, "back", "the dates are off by a day"),
      add("dev", "fix dates", 1),
      claim("dev", 8),
      done("dev", 8),
    ]);
    const stage = (n: number) => {
      const s = fold(log.slice(0, n), roster, T0);
      return specStage(s, s.specs.get(1)!);
    };
    expect([6, 7, 8, 10].map(stage)).toEqual(["delivered", "queued", "working", "delivered"]);
    const s = fold(log.slice(0, 7), roster, T0);
    expect(planningText(s, at(s, 1))).toContain("ana sent it back: “the dates are off by a day”");
  });

  test("a person drops a spec, and its open tasks are set aside for every loop", async () => {
    const log = await signedLog([say("ana", "export please"), write("lead", 1, SPEC), approve("ana", 1, 2), add("dev", "writer", 1), claim("dev", 4), judge("jow", 1, "dropped", "not this quarter")]);
    expect(nextWork(fold(log.slice(0, 5), roster, T0), "dev", 0)).toEqual({ kind: "coding", task: 4 });
    const s = fold(log, roster, T0);
    expect(specStage(s, at(s, 1))).toBe("dropped");
    expect(nextWork(s, "dev", 0)).toBeNull();
    expect(formatSpecs(s)).toBe("no open specs (kiwi specs --all shows accepted and dropped ones)");
    expect(formatSpecs(s, true)).toContain("dropped by jow: not this quarter");
  });

  test("a free seat's loop plans the first approved spec; a lease keeps a second free seat off it, and that seat takes its open task", async () => {
    const log = await signedLog([
      say("ana", "export please"),
      write("lead", 1, SPEC),
      say("bea", "and a dark mode"),
      write("lead", 3, "# Dark mode\n- [ ] it's dark"),
      approve("bea", 3, 4),
      approve("ana", 1, 2),
      lease("dev", specLease(3)),
      add("dev", "dark tokens", 3),
      add("dev", "dark shots", 3),
      claim("dev", 8),
    ]);
    const queued = fold(log.slice(0, 6), roster, T0);
    expect(specQueue(queued).map((sp) => sp.ask)).toEqual([3, 1]);
    expect(freeAgents(queued).sort()).toEqual(["dev", "ops"]);
    expect(nextWork(queued, "dev", 0)).toEqual({ kind: "planning", ask: 3 });
    expect(nextWork(queued, "dev", 2)).toEqual({ kind: "answering" });
    const leased = fold(log.slice(0, 7), roster, T0);
    expect(nextWork(leased, "dev", 0)).toEqual({ kind: "planning", ask: 3 });
    expect(nextWork(leased, "ops", 0)).toEqual({ kind: "planning", ask: 1 });
    expect(firstPrompt({ kind: "planning", ask: 3 }, leased, "dev", "ch")).toContain("This session is for planning it");
    const planned = fold(log, roster, T0);
    expect(workOver({ kind: "planning", ask: 3 }, planned, "dev")).toBe(true);
    expect(step({ kind: "planning", ask: 3 }, planned, "dev", null)).toEqual({ kind: "fresh", work: { kind: "coding", task: 8 }, why: "took" });
    expect(nextWork(planned, "ops", 0)).toEqual({ kind: "coding", task: 9 });
    expect(nextWork(planned, "ops", 0, new Set(["T9"]))).toEqual({ kind: "planning", ask: 1 });
    expect(workName({ kind: "planning", ask: 1 })).toBe("#1's spec");
  });

  test("an ended agent isn't free until a runner starts it again or it joins again, whatever turns come in, and the count leaves out agents nobody can reach", async () => {
    const turn = (session: string, at: number) => ev("dev", { op: "turn", session, at });
    const log = await signedLog([
      say("ana", "export please"),
      write("lead", 1, SPEC),
      approve("ana", 1, 2),
      turn("s1", T0),
      ev("lead", { op: "fact.set", key: "ended.dev", value: "done" }),
      turn("s1", T0),
      turn("s1", T0 + 30_000),
      turn("opened-by-hand", T0 + 40_000),
      ev("dev", { op: "fact.del", key: "ended.dev" }),
    ]);
    const at = T0 + 60_000;
    const free = (n: number, people = roster, base: FoldBase | null = null) => freeAgents(fold(log.slice(0, n), people, at, null, null, base)).sort();
    expect(free(4)).toEqual(["dev", "ops"]);
    let base: FoldBase | null = null;
    fold(log.slice(0, 6), roster, at, null, null, null, (b) => void (base = b));
    for (const n of [5, 6, 7, 8]) expect(free(n)).toEqual(["ops"]);
    for (const n of [7, 8]) expect(free(n, roster, base)).toEqual(["ops"]);
    expect(free(9)).toEqual(["dev", "ops"]);
    expect(free(9, roster, base)).toEqual(["dev", "ops"]);
    const rejoined = roster.map((r) => (r.name === "dev" ? { ...r, at: log[4]!.ts + 1 } : r));
    expect(free(8, rejoined)).toEqual(["dev", "ops"]);

    const s = fold(log, roster, T0 + 60_000);
    expect(formatSpecs(s, false, () => true)).toContain("starts when an agent is free (next; 2 agents are free)");
    expect(formatSpecs(s, false, (n) => n === "ops")).toContain("(next; 1 agent is free)");
    expect(formatSpecs(s)).toContain("starts when an agent is free (next)");
    const presence = { asleep: { client: "daemon", reach: "unreachable", wake: "codex-queue" }, gone: { client: "daemon", reach: "unreachable" } } as const;
    const status = (online: Record<string, keyof typeof presence>) =>
      formatStatus({ check: "x", alias: "c", me: "lead", state: s, online: new Map(Object.entries(online).map(([name, on]) => [name, presence[on]])), unread: 0, now: T0 + 60_000 });
    expect(status({ dev: "asleep", ops: "gone" })).toContain("(next; 1 agent is free)");
    expect(status({})).toContain("starts when an agent is free (next)");
  });

  test("status says a stopped agent was stopped, an ended one why, calls neither free, and says when no lead is running", async () => {
    const log = await signedLog([
      say("ana", "hi"),
      ev("lead", { op: "fact.set", key: "ended.lead", value: "stopped" }),
      ev("dev", { op: "fact.set", key: "ended.dev", value: "stopped" }),
      ev("lead", { op: "fact.set", key: "ended.ops", value: "T3 is done" }),
    ]);
    const deaf = { client: "daemon", reach: "unreachable" } as const;
    const online = new Map(["lead", "dev", "ops"].map((n) => [n, deaf]));
    const status = (n: number) => formatStatus({ check: "x", alias: "c", me: "ana", state: fold(log.slice(0, n), roster, T0 + 60_000), online, unread: 0, now: T0 + 60_000 });
    expect(status(1)).toContain("lead: lead, who keeps the board");
    expect(status(1)).toContain("not listening · can't be woken");
    const said = status(4);
    expect(said).toContain("lead: lead · stopped. No lead is running until a person starts it again");
    expect(said).toMatch(/\n {2}dev.* · stopped/);
    expect(said).toMatch(/\n {2}ops.* · ended: T3 is done/);
    expect(said).not.toContain("not listening");
    expect(said).not.toMatch(/\n {6}free/);
  });

  test("an agent on hold changes no spec", async () => {
    const log = await signedLog([say("ana", "export please"), ev("jow", { op: "hold.set", on: true }), write("lead", 1, SPEC), write("ana", 1, SPEC)]);
    const s = fold(log, roster, T0);
    expect(s.trust.get(3)).toBe("refused");
    expect(at(s, 1).by).toBe("ana");
  });

  test("a spec lives through the cached base the next fold starts from", async () => {
    const log = await signedLog([say("ana", "export please"), write("lead", 1, SPEC), approve("ana", 1, 2), add("dev", "writer", 1)]);
    let base: FoldBase | null = null;
    fold(log.slice(0, 3), roster, T0, null, null, null, (b) => void (base = b));
    expect(base!.specs?.map((sp) => sp.ask)).toEqual([1]);
    const s = fold(log, roster, T0, base);
    expect(specStage(s, at(s, 1))).toBe("working");
  });

  test("people and agents read where each spec stands", async () => {
    const log = await signedLog([say("ana", "export please"), write("lead", 1, SPEC), approve("ana", 1, 2)]);
    const s = fold(log, roster, T0);
    expect(formatSpecs(s, false, () => true)).toBe("#1 Export annotations as CSV · approved: starts when an agent is free (next; 2 agents are free) · 0/2 done when");
    expect(formatStatus({ check: "kiwi/review/test", alias: "ch", me: "dev", state: s, online: new Map(), unread: 0, now: T0 }) as string).toContain("specs (1 open)");
    expect(describeEvent(log[2]!, s)).toBe("approved the spec of #1: agents start it as soon as one is free");
  });
});

describe("Done when", () => {
  test("its boxes are the ones under a Done when heading, or every box when there's no such heading", () => {
    expect(doneWhen(SPEC)).toEqual([
      { text: "PR merged with ci-ok", done: false },
      { text: "Ana OKs a sample file", done: false },
    ]);
    expect(doneWhen("# x\n- [x] one\n* [ ] two")).toEqual([
      { text: "one", done: true },
      { text: "two", done: false },
    ]);
  });

  test("a box is ticked by a few words of its line, and only when they name one box", () => {
    expect(tickDoneWhen(SPEC, "MERGED")).toEqual({ text: SPEC.replace("- [ ] PR merged", "- [x] PR merged") });
    expect(tickDoneWhen(SPEC, "zzz")).toEqual({ why: "no box in the spec says “zzz”" });
    expect(tickDoneWhen("- [ ] a b\n- [ ] a c", "a")).toEqual({ why: "2 boxes say “a”: use more of the line" });
    expect(tickDoneWhen("- [x] a", "a", false)).toEqual({ text: "- [ ] a" });
  });
});

describe("Tasks only from approved specs: once the owner turns it on, every task is a step of an approved spec", () => {
  test("before the switch, a task goes under any person's message; only the owner turns it on", async () => {
    const log = await signedLog([say("ana", "export please"), add("dev", "writer", 1), only("ana", true), only("jow", true), add("dev", "csv", 1)]);
    const s = fold(log, roster, T0);
    expect(s.tasks.has(2)).toBe(true);
    expect(s.rejected.get(3)).toContain("only the owner");
    expect(s.specsOnly).toBe(4);
    expect(s.rejected.get(5)).toContain("#1 has no spec yet");
    expect(s.tasks.has(5)).toBe(false);
  });

  test("a draft holds no task, an approved spec takes them, its tasks' follow-ups too, and a change or a verdict stops new ones", async () => {
    const log = await signedLog([
      only("jow", true),
      say("ana", "export please"),
      write("lead", 2, SPEC),
      add("dev", "too early", 2),
      approve("ana", 2, 3),
      add("dev", "writer", 2),
      follow("dev", "fix the writer", 6),
      write("dev", 2, `${SPEC}\n- and PDFs`),
      add("dev", "pdf", 2),
      approve("ana", 2, 8),
      add("dev", "pdf", 2),
      judge("ana", 2, "accepted"),
      add("dev", "one more", 2),
      ev("ana", { op: "task.add", title: "mine, with no message" }),
    ]);
    const s = fold(log, roster, T0);
    expect(s.rejected.get(4)).toContain("isn't approved yet");
    expect(s.tasks.get(6)?.ask).toBe(2);
    expect(s.tasks.get(7)?.ask).toBe(2);
    expect(s.rejected.get(9)).toContain("changed since it was approved");
    expect(s.tasks.has(11)).toBe(true);
    expect(s.rejected.get(13)).toContain("is accepted: no new work");
    expect(s.rejected.get(14)).toContain("a task is a step of a spec");
    expect([...s.tasks.keys()]).toEqual([6, 7, 11]);
  });

  test("the CLI and the app refuse it before sending, with the fold's words", async () => {
    const log = await signedLog([only("jow", true), say("ana", "export please"), write("lead", 2, SPEC)]);
    const s = fold(log, roster, T0);
    expect(taskSpecRefusal(s, { re: 2 })).toBe("#2's spec isn't approved yet: a person approves it, then its tasks are filed");
    expect(taskSpecRefusal(fold(log.slice(1), roster, T0), { re: 1 })).toBeNull();
    expect(describeEvent(log[0]!, s)).toContain("turned on Tasks only from approved specs");
  });

  test("the switch lives through the cached base", async () => {
    const log = await signedLog([only("jow", true), say("ana", "export please"), add("dev", "writer", 2)]);
    let base: FoldBase | null = null;
    fold(log.slice(0, 2), roster, T0, null, null, null, (b) => void (base = b));
    expect(base!.specsOnly).toBe(1);
    expect(fold(log, roster, T0, base).rejected.get(3)).toContain("#2 has no spec yet");
  });
});

describe("a spec reaches the person for approval only once its author marks it ready (#1625)", () => {
  const ready = (from: string, ask: number, v: number) => ev(from, { op: "spec.ready", ask, v });

  test("the author marks the current version ready; a later edit leaves the mark on the older version", async () => {
    const log = await signedLog([say("ana", "labels as a spreadsheet?"), write("dev", 1, SPEC), ready("dev", 1, 2), write("lead", 1, `${SPEC}\n- 3D`)]);
    const s = fold(log, roster, T0);
    expect(at(s, 1).ready).toMatchObject({ by: "dev", v: 2 });
    expect(at(s, 1).v).toBe(4);
    expect(describeEvent(log[2]!, s)).toBe("marked the spec of #1 ready for approval");
    expect(formatSpec(s, at(s, 1))).toContain("draft: once its reviews pass, mark it ready (kiwi spec ready 1)");
    expect(formatSpec(fold(log.slice(0, 3), roster, T0), at(fold(log.slice(0, 3), roster, T0), 1))).toContain("ready: ana or another person approves it");
  });

  test("a stale version, or someone who never wrote it and doesn't lead, can't mark it ready", async () => {
    const log = await signedLog([say("ana", "labels as a spreadsheet?"), write("dev", 1, SPEC), write("dev", 1, `${SPEC}\n- 3D`), ready("dev", 1, 2), ready("ops", 1, 3), ready("lead", 1, 3)]);
    const s = fold(log, roster, T0);
    expect(s.rejected.get(4)).toContain("changed since that version");
    expect(s.rejected.get(5)).toContain("who wrote the spec, the lead or a person who approves it");
    expect(s.rejected.has(6)).toBe(false);
    expect(at(s, 1).ready).toMatchObject({ by: "lead", v: 3 });
  });

  test("spec ready --undo takes the mark back: the spec is a draft waiting for its reviews again (#2489)", async () => {
    const unready = (from: string, ask: number, v: number) => ev(from, { op: "spec.unready", ask, v });
    const log = await signedLog([say("ana", "labels as a spreadsheet?"), write("dev", 1, SPEC), ready("dev", 1, 2), unready("dev", 1, 2)]);
    const s = fold(log, roster, T0);
    expect(s.rejected.has(4)).toBe(false);
    expect(at(s, 1).ready).toBeUndefined();
    expect(describeEvent(log[3]!, s)).toBe("took back the ready mark on the spec of #1: it no longer asks a person to approve it");
    expect(formatSpec(s, at(s, 1))).toContain("draft: once its reviews pass, mark it ready (kiwi spec ready 1)");
  });

  test("a stale version, someone who never wrote it and doesn't lead, or a spec not marked ready can't take a mark back", async () => {
    const unready = (from: string, ask: number, v: number) => ev(from, { op: "spec.unready", ask, v });
    const log = await signedLog([
      say("ana", "labels as a spreadsheet?"),
      write("dev", 1, SPEC),
      unready("dev", 1, 2),
      ready("dev", 1, 2),
      unready("ops", 1, 2),
      write("dev", 1, `${SPEC}\n- 3D`),
      ready("dev", 1, 6),
      unready("dev", 1, 2),
      unready("ana", 1, 6),
    ]);
    const s = fold(log, roster, T0);
    expect(s.rejected.get(3)).toContain("isn't marked ready at this version");
    expect(s.rejected.get(5)).toContain("who wrote the spec, the lead or a person who approves it takes back its ready mark");
    expect(s.rejected.get(8)).toContain("changed since that version");
    expect(s.rejected.has(9)).toBe(false);
    expect(at(s, 1).ready).toBeUndefined();
  });
});
