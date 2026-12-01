import { beforeAll, describe, expect, test } from "bun:test";
import { takenOverLines } from "@kiwi/core/duty.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { EVENT_OPS_VERSION, PROTOCOL_VERSION, type Event, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { fold, type Roster } from "@kiwi/core/state.ts";
import { handoverCheckpointRefusal, senderCheckpointRefusal } from "@kiwi/core/state/lead.ts";
import type { StepSpec } from "@kiwi/core/steps.ts";

const T0 = 1_760_000_000_000;
const at = (s: number) => T0 + s * 1_000;
const MERGE: StepSpec = { words: "merge", detector: { kind: "pr-merged" } };

const ids: Record<string, Identity> = {};
let roster: Roster;
beforeAll(async () => {
  for (const n of ["jow", "lead", "spare", "ann", "mac"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jow", pk: ids.jow!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "lead", pk: ids.lead!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
    { name: "spare", pk: ids.spare!.pk, owner: false, at: 2, active: true, kind: "agent" },
    { name: "ann", pk: ids.ann!.pk, owner: false, at: 3, active: true, kind: "agent" },
    { name: "mac", pk: ids.mac!.pk, owner: false, at: 4, active: true, kind: "agent" },
  ];
});

async function channel() {
  const log: Message[] = [];
  const put = async (from: string, extra: Partial<Payload>): Promise<Message> => {
    const seq = log.length + 1;
    const payload: Payload = { v: PROTOCOL_VERSION, id: `s${seq}`, from, kind: "msg", body: "", ts: at(seq), ops: EVENT_OPS_VERSION, ...extra };
    const p = await sign(ids[from]!, payload);
    const m = { ...p, seq, rts: at(seq), sigOk: await verify(p) };
    log.push(m);
    return m;
  };
  const ev = (from: string, e: Event) => put(from, { kind: "event", ev: e });
  const state = () => fold(log, roster, at(10_000));
  const ask = (body: string, extra: Partial<Payload> = {}) => put("lead", { kind: "ask", body, to: ["jow"], ...extra });
  const task = async (title: string, owner?: string, steps: StepSpec[] = [MERGE]): Promise<number> =>
    (await ev("lead", { op: "task.add", title, ...(owner ? { owner } : {}), review: "mac", steps })).seq;
  const move = (from: string, t: number, to: "doing" | "review") => ev(from, { op: "task.update", task: t, state: to, ...(to === "review" ? { at: "1".repeat(40) } : {}) });
  const approve = (t: number) => ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", round: state().tasks.get(t)!.rounds.length, at: "1".repeat(40) });
  const hand = (checkpoint: string) => ev("lead", { op: "lead.duty", to: "spare", from: state().duty?.since ?? 0, checkpoint });
  const standby = () => ev("jow", { op: "lead.standby", name: "spare", on: true });
  return { put, ev, state, ask, task, move, approve, hand, standby };
}

const section = (lines: readonly string[], title: string): string[] => {
  const at = lines.findIndex((l) => l.startsWith(`  ${title}:`));
  const rows: string[] = [];
  for (let i = at + 1; i < lines.length && lines[i]!.startsWith("    "); i++) rows.push(lines[i]!.trim());
  return rows;
};

describe("the takeover printout lists only what is still open (#21488)", () => {
  test("a closed, an answered and a not-needed ask aren't listed as unanswered; an open one is", async () => {
    const c = await channel();
    await c.standby();
    const open = await c.ask("Ship 2.0 today?");
    const closed = await c.ask("Rename the repo?");
    await c.ev("lead", { op: "ask.close", ask: closed.seq, why: "settled in chat" });
    const answered = await c.ask("Keep the beta flag?");
    await c.put("jow", { body: "yes, keep it", re: [answered.seq], to: ["lead"] });
    const step = await c.ask("Rotate the signing key", { step: { why: "the release waits on it", needsPerson: "the key is on your Mac" } });
    await c.put("jow", { body: "Not needed", re: [step.seq], to: ["lead"], stepReply: { outcome: "not-needed", reason: "it was rotated last week" } });
    await c.hand(`All asks: #${open.seq} #${closed.seq} #${answered.seq} #${step.seq}.`);
    const s = c.state();
    expect([...s.rejected.values()]).toEqual([]);
    expect(s.lead).toBe("spare");
    expect(section(takenOverLines(s, "spare", at(10_000)), "asks the Lead put to people, not answered yet")).toEqual([`#${open.seq} to jow, asked by lead`]);
    expect(s.openAsks.map((a) => a.seq)).toEqual([open.seq]);
  });

  test("a task in todo, doing, review and landing is listed and required by the handing client's check; one without an owner says so; a done one is in neither", async () => {
    const c = await channel();
    await c.standby();
    const todo = await c.task("plan the export");
    const doing = await c.task("build the export", "ann");
    await c.move("ann", doing, "doing");
    const review = await c.task("review the export", "ann");
    await c.move("ann", review, "doing");
    await c.move("ann", review, "review");
    const landing = await c.task("land the export", "ann");
    await c.move("ann", landing, "doing");
    await c.move("ann", landing, "review");
    await c.approve(landing);
    const done = await c.task("old export", "ann", []);
    await c.move("ann", done, "doing");
    await c.move("ann", done, "review");
    await c.approve(done);
    const before = c.state();
    expect([todo, doing, review, landing, done].map((t) => before.tasks.get(t)!.state)).toEqual(["todo", "doing", "review", "landing", "done"]);

    expect(senderCheckpointRefusal("nothing named", before)).toContain(`leaves out T${todo}, T${doing}, T${review}, T${landing}`);
    expect(senderCheckpointRefusal("nothing named", before)).not.toContain(`T${done}`);
    expect(senderCheckpointRefusal(`T${todo} T${doing} T${review} T${landing}`, before)).toBeNull();
    expect(handoverCheckpointRefusal(`T${todo} T${doing} T${review}`, before.tasks.values(), [])).toBeNull();

    await c.hand(`T${todo} T${doing} T${review} T${landing}`);
    const s = c.state();
    expect(s.lead).toBe("spare");
    expect(section(takenOverLines(s, "spare", at(10_000)), "tasks in flight")).toEqual([
      `T${todo} plan the export: todo, no owner`,
      `T${doing} build the export: doing, ann`,
      `T${review} review the export: review, ann`,
      `T${landing} land the export: landing, ann`,
    ]);
  });

  test("a checkpoint missing two tasks and one question is refused with all three ids in one message; a complete one is accepted", async () => {
    const c = await channel();
    const a = await c.task("first", "ann");
    await c.move("ann", a, "doing");
    const b = await c.task("second", "ann");
    await c.move("ann", b, "doing");
    const q = await c.ask("Ship 2.0 today?");
    const s = c.state();
    expect(senderCheckpointRefusal("where we stand", s)).toBe(
      `a handover checkpoint names everything still open, each task (T7) and question (#123) by its id; this one leaves out T${a}, T${b}, #${q.seq}`,
    );
    expect(senderCheckpointRefusal(`T${a} and T${b} are being built; #${q.seq} waits for jow.`, s)).toBeNull();
  });
});
