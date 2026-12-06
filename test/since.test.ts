import { beforeAll, describe, expect, test } from "bun:test";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION, type Event, type Kind, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { sinceLines, sinceOf, seqAt, waitingOn } from "@kiwi/core/since.ts";
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts";

const NAMES = ["jon", "owl", "win", "mac"] as const;
type Name = (typeof NAMES)[number];
const ids: Record<string, Identity> = {};
beforeAll(async () => {
  for (const n of NAMES) ids[n] = await generateIdentity(n);
});

const NOW = 10_000;

const roster = (): Roster => [
  { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
  { name: "owl", pk: ids.owl!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
  { name: "win", pk: ids.win!.pk, owner: false, at: 2, active: true, kind: "agent" },
  { name: "mac", pk: ids.mac!.pk, owner: false, at: 3, active: true, kind: "agent" },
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
  const add = async (title: string, owner?: Name): Promise<number> => (await ev("owl", { op: "task.add", title, ...(owner ? { owner } : {}) })).seq;
  const set = (from: Name, task: number, state: "doing" | "done") => ev(from, { op: "task.update", task, state });
  const state = (): ChannelState => fold(log, roster(), NOW);
  return { log, say, ev, add, set, state };
}

describe("since you looked (flow step 2)", () => {
  test("splits what moved after a point into landed, started, new and dropped", async () => {
    const c = channel();
    const shipped = await c.add("ship", "win");
    const begun = await c.add("begin", "mac");
    const scrapped = await c.add("scrap", "win");
    const mark = c.log.length;
    await c.set("win", shipped, "doing");
    await c.set("win", shipped, "done");
    await c.set("mac", begun, "doing");
    await c.ev("owl", { op: "task.update", task: scrapped, state: "cancelled", note: "not needed" });
    const fresh = await c.add("fresh");
    const s = sinceOf(c.state(), c.log, mark, NOW);
    expect(s.landed.map((r) => r.task)).toEqual([shipped]);
    expect(s.started.map((r) => r.task)).toEqual([begun]);
    expect(s.added.map((r) => r.task)).toEqual([fresh]);
    expect(s.dropped.map((r) => r.task)).toEqual([scrapped]);
    expect(s.landed[0]!.how).toBe("done");
    const lines = sinceLines(s, "2h");
    expect(lines[0]).toBe(`since 2h (after #${mark}):`);
    expect(lines).toContain(`    T${begun} begin`);
  });

  test("names the gate that holds the most tasks", async () => {
    const c = channel();
    const a = await c.add("a", "win");
    const b = await c.add("b", "mac");
    await c.set("win", a, "doing");
    await c.set("mac", b, "doing");
    const ask = await c.say("win", "ask", "Which one?", { to: ["jon"], holds: [a, b] });
    const s = sinceOf(c.state(), c.log, 0, NOW);
    expect(s.bottleneck).toEqual({ gate: `jon to answer #${ask.seq}`, tasks: [a, b] });
    expect(waitingOn(c.state(), NOW)).toEqual({ who: "jon", tasks: [a, b] });
  });

  test("a quiet channel says nothing moved, and a time maps to the last message before it", async () => {
    const c = channel();
    await c.add("idle", "win");
    expect(sinceLines(sinceOf(c.state(), c.log, c.log.length, NOW), "1h")).toEqual([`since 1h (after #${c.log.length}):`, "  nothing moved"]);
    expect(seqAt(c.log, 1)).toBe(0);
    expect(seqAt(c.log, 99)).toBe(c.log.length);
  });
});
