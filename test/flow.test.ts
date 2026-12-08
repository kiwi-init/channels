import { beforeAll, describe, expect, test } from "bun:test";
import { actionText, gateHead, gateNote, mergeMethod, parseRules, planFlow, rulesOf, type FlowRules } from "@kiwi/core/flow.ts";
import { generateIdentity, sign, verify, type Identity } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION, type Event, type Kind, type MergeMethod, type Message, type Payload } from "@kiwi/core/protocol.ts";
import { fold, type ChannelState, type Roster } from "@kiwi/core/state.ts";

const NAMES = ["jon", "owl", "win", "mac"] as const;
type Name = (typeof NAMES)[number];
const ids: Record<string, Identity> = {};
beforeAll(async () => {
  for (const n of NAMES) ids[n] = await generateIdentity(n);
});

const MIN = 60_000;

const roster = (): Roster => [
  { name: "jon", pk: ids.jon!.pk, owner: true, at: 0, active: true, kind: "human" },
  { name: "owl", pk: ids.owl!.pk, owner: false, at: 1, active: true, kind: "agent", role: "lead" },
  { name: "win", pk: ids.win!.pk, owner: false, at: 2, active: true, kind: "agent" },
  { name: "mac", pk: ids.mac!.pk, owner: false, at: 3, active: true, kind: "agent" },
];

function channel() {
  const log: Message[] = [];
  const say = async (from: Name, kind: Kind, body: string, extra: Partial<Pick<Message, "to" | "ev" | "holds">> = {}, ts = log.length + 1): Promise<Message> => {
    const seq = log.length + 1;
    const payload: Payload = { v: PROTOCOL_VERSION, id: `s${seq}`, from, kind, body, ts, ...extra };
    const p = await sign(ids[from]!, payload);
    const m = { ...p, seq, rts: ts, sigOk: await verify(p) };
    log.push(m);
    return m;
  };
  const ev = (from: Name, e: Event, ts?: number) => say(from, "event", "", { ev: e }, ts);
  const add = async (owner?: Name): Promise<number> => (await ev("owl", { op: "task.add", title: "ship", ...(owner ? { owner } : {}) })).seq;
  const state = (now: number): ChannelState => fold(log, roster(), now);
  return { log, say, ev, add, state };
}

const on: FlowRules = { mode: "on", place: true, limit: 1, land: true, gates: [], escalateMs: 60 * MIN };
const all = () => true;

describe("flow rules (step 4)", () => {
  test("rules are a JSON object with checked fields, and defaults leave flow off", () => {
    expect(parseRules('{"mode":"dry","place":true,"escalate":30}')).toEqual({ mode: "dry", place: true, limit: 1, land: false, gates: [], escalateMs: 30 * MIN });
    expect(parseRules("mode: on")).toBe("the flow note isn't JSON");
    expect(parseRules('{"mode":"fast"}')).toBe('mode is "off", "dry" or "on"');
    expect(parseRules('{"limit":0}')).toContain("limit");
    expect(parseRules('{"gates":["Bad Name"]}')).toContain("gates");
    expect(parseRules('{"escalate":1}')).toContain("escalate");
  });

  test("only the owner's note counts", async () => {
    const c = channel();
    expect(rulesOf(c.state(100))).toMatchObject({ rules: { mode: "off" } });
    await c.ev("owl", { op: "fact.set", key: "flow", value: '{"mode":"on"}' });
    expect(rulesOf(c.state(100))).toEqual({ error: "the flow note was set by owl, not the owner, so it's ignored" });
    await c.ev("jon", { op: "fact.set", key: "flow", value: '{"mode":"on","place":true}' });
    expect(rulesOf(c.state(100))).toMatchObject({ by: "jon", rules: { mode: "on", place: true } });
  });
});

describe("the runner's plan (steps 4 to 6)", () => {
  test("off plans nothing; on places unowned work on an idle agent, never the lead, one task each", async () => {
    const c = channel();
    const a = await c.add();
    const b = await c.add();
    const third = await c.add();
    const s = c.state(100);
    expect(planFlow(s, { ...on, mode: "off" }, all, 100)).toEqual([]);
    const plan = planFlow(s, on, all, 100).filter((x) => x.kind === "place");
    expect(plan.map((x) => [x.task, x.kind === "place" ? x.to : ""])).toEqual([
      [a, "mac"],
      [b, "win"],
    ]);
    expect(plan.some((x) => x.task === third)).toBe(false);
    expect(actionText(plan[0]!)).toBe(`place T${a} on mac: idle, and nobody has context on it`);
  });

  test("an agent away or already busy isn't given work", async () => {
    const c = channel();
    const busy = await c.add("win");
    await c.ev("win", { op: "task.update", task: busy, state: "doing" });
    await c.add();
    expect(planFlow(c.state(100), on, (n) => n !== "mac", 100).filter((x) => x.kind === "place")).toEqual([]);
  });

  test("a task held by a decision past the escalation time is escalated once per decision", async () => {
    const c = channel();
    const t = await c.add("win");
    await c.ev("win", { op: "task.update", task: t, state: "doing" });
    const ask = await c.say("win", "ask", "Which one?", { to: ["jon"], holds: [t] }, 1_000);
    expect(planFlow(c.state(30 * MIN), on, all, 30 * MIN).filter((x) => x.kind === "escalate")).toEqual([]);
    const late = planFlow(c.state(2 * 60 * MIN), on, all, 2 * 60 * MIN).filter((x) => x.kind === "escalate");
    expect(late).toEqual([{ kind: "escalate", task: t, key: `ask:${ask.seq}`, why: `T${t} has waited 120m on #${ask.seq}` }]);
  });

  test("a long wait is escalated, and a task with no linked pull request is never merged", async () => {
    const c = channel();
    const t = await c.add("mac");
    await c.ev("mac", { op: "task.update", task: t, state: "doing" });
    await c.ev("mac", { op: "task.wait", task: t, reason: "the deploy" }, 1_000);
    const plan = planFlow(c.state(90 * MIN), on, all, 90 * MIN);
    expect(plan.find((x) => x.kind === "escalate")).toMatchObject({ task: t, why: `T${t} has waited 90m on: the deploy` });
    expect(plan.some((x) => x.kind === "land")).toBe(false);
  });

  test("a landing task whose pull request is green at its head is merged, and only with every gate the rules name", async () => {
    const c = channel();
    const S = "1".repeat(40);
    const github = (items: Record<string, unknown>[]) => c.ev("jon", { op: "github", items: items.map((i) => ({ repo: "o/r", at: c.log.length + 1, ...i })) } as Event);
    await c.ev("jon", { op: "branch.prefix.set", prefix: "T" });
    const t = (await c.ev("owl", { op: "task.add", title: "ship", owner: "win", review: "mac", then: "merge" })).seq;
    await c.ev("win", { op: "task.update", task: t, state: "doing" });
    await github([{ event: "pull_request", action: "opened", number: 7, state: "open", branch: `T${t}-x`, sha: S }]);
    await github([{ event: "check_run", sha: S, name: "build", run: 1, attempt: 1, status: "in_progress" }]);
    await c.ev("win", { op: "task.update", task: t, state: "review", at: S });
    await c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: S });
    const running = c.state(100);
    expect(running.tasks.get(t)!.state).toBe("landing");
    expect(planFlow(running, on, all, 100).some((x) => x.kind === "land")).toBe(false);
    await github([{ event: "check_run", sha: S, name: "build", run: 1, attempt: 1, status: "completed", conclusion: "success" }]);
    await c.ev("jon", { op: "github.rules", repo: "o/r", branch: "main", required: ["build"], merge: ["squash"] });
    const green = c.state(100);
    expect(planFlow(green, on, all, 100).filter((x) => x.kind === "land")).toEqual([{ kind: "land", task: t, repo: "o/r", number: 7, head: S, method: "squash", why: "1 checks green at 1111111" }]);
    expect(planFlow(green, { ...on, land: false }, all, 100).some((x) => x.kind === "land")).toBe(false);
    expect(planFlow(green, { ...on, gates: ["smoke"] }, all, 100).some((x) => x.kind === "land")).toBe(false);
    await c.ev("mac", { op: "task.update", task: t, note: `gate smoke passed at ${S} in 3s (exit 0)` });
    expect(planFlow(c.state(100), { ...on, gates: ["smoke"] }, all, 100).filter((x) => x.kind === "land")).toHaveLength(1);
  });
});

describe("what the runner lands on (#2831)", () => {
  const S = "1".repeat(40);
  const S2 = "2".repeat(40);
  const smoke: FlowRules = { ...on, gates: ["smoke"] };
  type Rules = { required: string[]; merge: MergeMethod[] } | null;

  async function landing(o: { opener?: Name | null; author?: string; rules?: Rules } = {}) {
    const c = channel();
    const github = (items: Record<string, unknown>[]) => c.ev("jon", { op: "github", items: items.map((i) => ({ repo: "o/r", at: c.log.length + 1, ...i })) } as Event);
    await c.ev("jon", { op: "branch.prefix.set", prefix: "T" });
    const t = (await c.ev("owl", { op: "task.add", title: "ship", owner: "win", review: "mac", then: "merge" })).seq;
    await c.ev("win", { op: "task.update", task: t, state: "doing" });
    await github([{ event: "pull_request", action: "opened", number: 7, state: "open", branch: `T${t}-x`, sha: S, by: o.author ?? "win" }]);
    await github([{ event: "check_run", sha: S, name: "build", run: 1, attempt: 1, status: "completed", conclusion: "success" }]);
    const rules = o.rules === undefined ? { required: ["build"], merge: ["squash"] satisfies MergeMethod[] } : o.rules;
    if (rules) await c.ev("jon", { op: "github.rules", repo: "o/r", branch: "main", ...rules });
    if (o.opener === null) await c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", at: S });
    else {
      await c.ev(o.opener ?? "win", { op: "task.update", task: t, state: "review", at: S });
      await c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: S });
    }
    expect(c.state(100).tasks.get(t)!.state).toBe("landing");
    const gate = (by: Name, text: string) => c.ev(by, { op: "task.update", task: t, note: text });
    const lands = (rules: FlowRules = smoke) => planFlow(c.state(100), rules, all, 100).some((x) => x.kind === "land");
    const held = () => planFlow(c.state(100), on, all, 100).filter((x) => x.kind === "held");
    return { c, t, github, gate, lands, held };
  }

  test("the task's builder can't pass its own gate, by kiwi gate or a plain note", async () => {
    const l = await landing();
    await l.gate("win", `gate smoke passed at ${S} in 3s (exit 0)`);
    expect(l.lands()).toBe(false);
    await l.gate("win", `gate smoke passed at ${S}`);
    expect(l.lands()).toBe(false);
  });

  test("whoever opened the review round can't pass the gate either", async () => {
    const l = await landing({ opener: "owl" });
    await l.gate("owl", `gate smoke passed at ${S} (reported)`);
    expect(l.lands()).toBe(false);
  });

  test("a reviewer who opened the round and then approved it can't pass the gate", async () => {
    const l = await landing({ opener: "mac" });
    const round = l.c.state(100).tasks.get(l.t)!.rounds[0]!;
    expect(round).toMatchObject({ by: "mac", result: { kind: "approved", by: "mac" } });
    expect(round.result.kind === "approved" && round.result.seq).not.toBe(round.seq);
    await l.gate("mac", `gate smoke passed at ${S} (reported)`);
    expect(l.lands()).toBe(false);
  });

  test("a reviewer whose approval made the round itself, in one event, may pass the gate", async () => {
    const l = await landing({ opener: null });
    const round = l.c.state(100).tasks.get(l.t)!.rounds[0]!;
    expect(round).toMatchObject({ by: "mac", result: { kind: "approved", by: "mac", seq: round.seq } });
    await l.gate("mac", `gate smoke passed at ${S} (reported)`);
    expect(l.lands()).toBe(true);
  });

  test("a member whose handle is the pull request's author can't pass the gate", async () => {
    const l = await landing({ author: "owl" });
    await l.gate("owl", `gate smoke passed at ${S} (reported)`);
    expect(l.lands()).toBe(false);
  });

  test("a gate passed at an older head, or at no head, doesn't land the new one", async () => {
    const l = await landing();
    await l.gate("mac", `gate smoke passed at ${S} in 3s (exit 0)`);
    expect(l.lands()).toBe(true);
    await l.github([{ event: "pull_request", action: "synchronize", number: 7, state: "open", branch: `T${l.t}-x`, sha: S2 }]);
    await l.github([{ event: "check_run", sha: S2, name: "build", run: 2, attempt: 1, status: "completed", conclusion: "success" }]);
    await l.c.ev("win", { op: "task.update", task: l.t, state: "review", at: S2 });
    await l.c.ev("mac", { op: "task.update", task: l.t, state: "done", verdict: "approved", round: 2, at: S2 });
    expect(l.c.state(100).tasks.get(l.t)!.state).toBe("landing");
    expect(l.lands()).toBe(false);
    await l.gate("mac", "gate smoke passed in 3s (exit 0)");
    expect(l.lands()).toBe(false);
    await l.gate("mac", `gate smoke passed at ${S2} in 3s (exit 0)`);
    expect(l.lands()).toBe(true);
  });

  test("a gate passed at the head by someone else, or by the channel's owner, lands it; a newer failure there stops it", async () => {
    const byOwner = await landing({ author: "jon" });
    await byOwner.gate("jon", `gate smoke passed at ${S} (reported)`);
    expect(byOwner.lands()).toBe(true);
    const l = await landing();
    await l.gate("mac", `gate smoke passed at ${S} (reported)`);
    expect(l.lands()).toBe(true);
    await l.gate("mac", `gate smoke failed at ${S} (exit 1)`);
    expect(l.lands()).toBe(false);
  });

  test("no landing while the repo's rules are unread or require no checks, each with its own reason", async () => {
    const unread = await landing({ rules: null });
    expect(unread.lands(on)).toBe(false);
    expect(unread.held()).toEqual([{ kind: "held", task: unread.t, repo: "o/r", number: 7, why: "o/r's merge rules aren't read yet, so the checks that must pass are unknown" }]);
    const none = await landing({ rules: { required: [], merge: ["squash"] } });
    expect(none.lands(on)).toBe(false);
    expect(none.held()).toEqual([{ kind: "held", task: none.t, repo: "o/r", number: 7, why: "o/r's rules require no checks, so green can't mean every check ran" }]);
    expect(actionText(none.held()[0]!)).toBe(`not merging o/r#7 for T${none.t}: o/r's rules require no checks, so green can't mean every check ran`);
  });

  test("kiwi gate's note names the head it read before the run, and that note lands it; a task with no pull request gets a note without one", async () => {
    const l = await landing();
    const task = () => l.c.state(100).tasks.get(l.t)!;
    const head = gateHead(l.c.state(100), task());
    expect(head).toBe(S);
    const note = gateNote("smoke", true, head, " in 3s (exit 0)");
    expect(note).toBe(`gate smoke passed at ${S} in 3s (exit 0)`);
    await l.github([{ event: "pull_request", action: "synchronize", number: 7, state: "open", branch: `T${l.t}-x`, sha: S2 }]);
    expect(gateHead(l.c.state(100), task())).toBe(S2);
    await l.gate("mac", note);
    expect(l.c.state(100).tasks.get(l.t)!.notes.at(-1)!.text).toContain(`at ${S}`);
    const bare = channel();
    const t = await bare.add("win");
    expect(gateHead(bare.state(100), bare.state(100).tasks.get(t)!)).toBeUndefined();
    expect(gateNote("smoke", false, undefined, " (exit 1)")).toBe("gate smoke failed (exit 1)");
    const fresh = await landing();
    await fresh.gate("mac", gateNote("smoke", true, gateHead(fresh.c.state(100), fresh.c.state(100).tasks.get(fresh.t)!), " in 3s (exit 0)"));
    expect(fresh.lands()).toBe(true);
  });

  test("the merge method is one the repo allows: squash first, else the first allowed, else none", async () => {
    expect(mergeMethod(["merge", "squash", "rebase"])).toBe("squash");
    expect(mergeMethod(["rebase", "merge"])).toBe("rebase");
    expect(mergeMethod([])).toBeUndefined();
    const rebase = await landing({ rules: { required: ["build"], merge: ["rebase"] } });
    expect(planFlow(rebase.c.state(100), on, all, 100).find((x) => x.kind === "land")).toMatchObject({ method: "rebase" });
    const none = await landing({ rules: { required: ["build"], merge: [] } });
    expect(none.lands(on)).toBe(false);
    expect(none.held()).toMatchObject([{ why: "o/r's rules allow no merge method" }]);
  });
});
