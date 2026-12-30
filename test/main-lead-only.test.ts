import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { type Event, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { wellFormed } from "@kiwi/core/protocol-checks.ts";
import { fold, MAIN_LEAD_ONLY, type Roster } from "@kiwi/core/state.ts";
import { describeEvent } from "@kiwi/core/format.ts";

const ids: Record<string, Identity> = {};
let seq = 0;
async function put(from: string, p: Partial<Payload>): Promise<Message> {
  seq++;
  const signed = await sign(ids[from]!, { v: 1 as const, id: crypto.randomUUID(), from, kind: "msg" as const, body: "", ts: seq, ...p } as Payload);
  return { ...signed, seq, rts: seq, sigOk: await verify(signed) };
}
const ev = (from: string, e: Event) => put(from, { kind: "event", ev: e });
const on = (from = "jon") => ev(from, { op: "main.lead.set", on: true });
const refused = (log: Message[], m: Message) => fold(log, roster).rejected.get(m.seq);

let roster: Roster;
beforeAll(async () => {
  for (const n of ["jon", "owl", "win"]) ids[n] = await generateIdentity(n);
  roster = [
    { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
    { name: "owl", pk: ids.owl!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
    { name: "win", pk: ids.win!.pk, owner: false, at: 2, active: true, kind: "agent" },
  ];
});

describe("the orchestrator's chat kept to it and people", () => {
  test("the op takes on/off and reads as words", async () => {
    const base = { v: 1 as const, id: "x", from: "jon", body: "", ts: 1, sig: "s", pk: "p" };
    expect(wellFormed({ ...base, kind: "event", ev: { op: "main.lead.set", on: true } })).toBe(true);
    expect(wellFormed({ ...base, kind: "event", ev: { op: "main.lead.set", on: "yes" } })).toBe(false);
    expect(describeEvent(await on())).toContain("orchestrator");
  });

  test("off by default: any agent posts in the orchestrator's chat", async () => {
    const said = await put("win", { body: "pushed the fix" });
    const log = [said];
    expect(fold(log, roster).mainLeadOnly).toBe(false);
    expect(refused(log, said)).toBeUndefined();
  });

  test("on: another agent's post in the orchestrator's chat is refused; the lead's and a person's aren't", async () => {
    const switched = await on();
    const agent = await put("win", { body: "pushed the fix" });
    const lead = await put("owl", { body: "win pushed the fix" });
    const person = await put("jon", { body: "thanks" });
    const log = [switched, agent, lead, person];
    expect(fold(log, roster).mainLeadOnly).toBe(true);
    expect(refused(log, agent)).toBe(MAIN_LEAD_ONLY);
    expect(refused(log, lead)).toBeUndefined();
    expect(refused(log, person)).toBeUndefined();
  });

  test("on: agents still write in a task's thread, a DM, and under a thread's messages", async () => {
    const switched = await on();
    const task = await ev("owl", { op: "task.add", title: "Fix the login" });
    const inTask = await put("win", { body: "on it", task: task.seq });
    const dm = await put("win", { body: "a question", to: ["owl"], dm: true });
    const under = await put("win", { body: "done", re: [inTask.seq] });
    const log = [switched, task, inTask, dm, under];
    expect(refused(log, inTask)).toBeUndefined();
    expect(refused(log, dm)).toBeUndefined();
    expect(refused(log, under)).toBeUndefined();
  });

  test("on: a reply under a message there stays in the orchestrator's chat, so it's refused", async () => {
    const switched = await on();
    const lead = await put("owl", { body: "status?" });
    const reply = await put("win", { body: "fine", re: [lead.seq] });
    expect(refused([switched, lead, reply], reply)).toBe(MAIN_LEAD_ONLY);
  });

  test("only the owner turns it on", async () => {
    const tried = await on("owl");
    const agent = await put("win", { body: "pushed the fix" });
    const log = [tried, agent];
    expect(fold(log, roster).mainLeadOnly).toBe(false);
    expect(refused(log, agent)).toBeUndefined();
    expect(refused(log, tried)).toContain("only the owner");
  });
});
