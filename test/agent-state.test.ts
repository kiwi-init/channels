import { beforeAll, describe, expect, test } from "bun:test";
import { agentStates, unplacedLine, unplacedTasks, waitingText, type AgentState } from "@kiwi/core/agent-state.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION, type Event, type Kind, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts";

const NAMES = ["jon", "owl", "win", "mac", "zed"] as const;
type Name = (typeof NAMES)[number];
const ids: Record<string, Identity> = {};
beforeAll(async () => {
  for (const n of NAMES) ids[n] = await generateIdentity(n);
});

const NOW = 10_000;

const roster: Roster = [
  { name: "jon", pk: "", owner: true, at: 0, active: true, kind: "human" },
  { name: "owl", pk: "", owner: false, at: 1, active: true, kind: "agent", role: "lead" },
  { name: "win", pk: "", owner: false, at: 2, active: true, kind: "agent" },
  { name: "mac", pk: "", owner: false, at: 3, active: true, kind: "agent" },
  { name: "zed", pk: "", owner: false, at: 4, active: true, kind: "agent" },
];

function channel() {
  const log: Message[] = [];
  const say = async (from: Name, kind: Kind, body: string, extra: Partial<Pick<Message, "to" | "ev" | "holds">> = {}): Promise<Message> => {
    const seq = log.length + 1;
    const payload: Payload = { v: PROTOCOL_VERSION, id: `s${seq}`, from, kind, body, ts: seq, ...extra };
    const p = await sign(ids[from]!, payload);
    const m = { ...p, seq, rts: seq, sigOk: await verify(p) };
    log.push(m);
    return m;
  };
  const ev = (from: Name, e: Event) => say(from, "event", "", { ev: e });
  const add = async (owner?: Name): Promise<number> => (await ev("owl", { op: "task.add", title: "ship", ...(owner ? { owner } : {}) })).seq;
  const start = (from: Name, task: number) => ev(from, { op: "task.update", task, state: "doing" });
  const state = (): ChannelState =>
    fold(
      log,
      roster.map((r) => ({ ...r, pk: ids[r.name]!.pk })),
      NOW,
    );
  return { say, ev, add, start, state };
}

const online =
  (away: readonly string[] = []) =>
  (n: string) =>
    !away.includes(n);
const byName = (s: ChannelState, away: readonly string[] = []): Map<string, AgentState> => new Map(agentStates(s, online(away), NOW).map((a) => [a.name, a]));

describe("each agent is in one derived state (flow step 1)", () => {
  test("working on its own task, idle with nothing, away with no daemon; people are left out", async () => {
    const c = channel();
    const t = await c.add("win");
    await c.start("win", t);
    const s = byName(c.state(), ["zed"]);
    expect([...s.keys()]).toEqual(["mac", "owl", "win", "zed"]);
    expect(s.get("win")).toEqual({ name: "win", state: "working", task: t });
    expect(s.get("mac")).toEqual({ name: "mac", state: "idle" });
    expect(s.get("zed")).toEqual({ name: "zed", state: "away" });
  });

  test("a task held by a decision makes its owner wait on that decision", async () => {
    const c = channel();
    const t = await c.add("win");
    await c.start("win", t);
    const ask = await c.say("win", "ask", "Which one?", { to: ["jon"], holds: [t] });
    const win = byName(c.state()).get("win")!;
    expect(win).toEqual({ name: "win", state: "waiting", task: t, gate: { kind: "decision", ask: ask.seq, by: "jon" } });
    expect(waitingText(win)).toBe(`waiting on T${t} for a decision from jon (#${ask.seq})`);
  });

  test("a task waiting on something outside names it as the gate", async () => {
    const c = channel();
    const t = await c.add("mac");
    await c.start("mac", t);
    await c.ev("mac", { op: "task.wait", task: t, reason: "the deploy to finish" });
    expect(byName(c.state()).get("mac")).toEqual({ name: "mac", state: "waiting", task: t, gate: { kind: "wait", reason: "the deploy to finish" } });
  });

  test("a running gate is a check the agent waits on", async () => {
    const c = channel();
    const t = await c.add("mac");
    await c.start("mac", t);
    await c.ev("mac", { op: "task.wait", task: t, reason: "gate unit: running" });
    expect(byName(c.state()).get("mac")).toMatchObject({ state: "waiting", task: t, gate: { kind: "check", step: "gate unit" } });
  });

  test("an agent queued for a lease waits on the lease and its holder", async () => {
    const c = channel();
    const t = await c.add("mac");
    await c.start("mac", t);
    await c.ev("win", { op: "lease.take", name: "build", ttl: 600 });
    await c.ev("mac", { op: "lease.take", name: "build", ttl: 600, task: t });
    expect(byName(c.state()).get("mac")).toEqual({ name: "mac", state: "waiting", task: t, gate: { kind: "lease", name: "build", holder: "win" } });
  });

  test("work nobody owns is unplaced, and status says so while an agent is idle", async () => {
    const c = channel();
    const owned = await c.add("win");
    await c.start("win", owned);
    const loose = await c.add();
    const s = c.state();
    expect(unplacedTasks(s, NOW)).toEqual([loose]);
    expect(unplacedLine(agentStates(s, online(), NOW), unplacedTasks(s, NOW))).toBe(`unplaced work: T${loose} has no owner while mac, owl, zed are idle`);
  });

  test("nothing unplaced or nobody idle: no fault line", async () => {
    const c = channel();
    const t = await c.add("win");
    await c.start("win", t);
    const s = c.state();
    expect(unplacedLine(agentStates(s, online(), NOW), unplacedTasks(s, NOW))).toBeNull();
  });
});
