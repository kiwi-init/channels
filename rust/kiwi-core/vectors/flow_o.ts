// Writes flow_o.json.gz: what the TypeScript runner plans (planFlow in flow.ts) and the
// helpers around it (parseRules, rulesOf, gateHead, gateNote, actionText), over every
// channel state recorded in fold.json.gz, under several FlowRules (the defaults and a
// variation of every field), three online sets (everyone, no one, every other member) and
// three times (soon after the last message, two hours on, forty days on so every timer has
// fired); then over recorded states with asks, waits and flow notes patched in, and over
// made-up channels (the flow tests' scenarios, folded after every message) where tasks are
// placed with and without context, escalated, merged and held.
// tests/flow_o_vectors.rs reads each case's state from fold.json.gz (or the state written
// here), applies the same patches, and must plan the same actions, JSON for JSON.
// Run from the repo root: bun rust/kiwi-core/vectors/flow_o.ts
import { fold } from "../../../packages/core/src/state/fold.ts";
import { actionText, gateHead, gateNote, parseRules, planFlow, rulesOf, type FlowAction, type FlowRules } from "../../../packages/core/src/flow.ts";
import type { ChannelState } from "../../../packages/core/src/state.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";

type Case = { test: string; messages: Message[]; roster: never; now: number; roomsFloor: never; guardFloor: never; state?: unknown };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const json = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));
const undef = <T>(x: T | undefined | null): T | null => (x === undefined ? null : x);

// ---- the rules each state is planned under ----
const RULES: FlowRules[] = [
  { mode: "off", place: false, limit: 1, land: false, gates: [], escalateMs: 60 * MIN },
  { mode: "on", place: true, limit: 1, land: true, gates: [], escalateMs: 60 * MIN },
  { mode: "dry", place: true, limit: 3, land: true, gates: ["smoke"], escalateMs: 5 * MIN },
  { mode: "on", place: false, limit: 1, land: true, gates: ["smoke", "e2e"], escalateMs: 5.00001 * MIN },
  { mode: "on", place: true, limit: 10, land: false, gates: [], escalateMs: DAY },
  { mode: "dry", place: true, limit: 2, land: true, gates: [], escalateMs: 30 * MIN },
  { mode: "off", place: true, limit: 5, land: true, gates: ["smoke"], escalateMs: 5 * MIN },
];
// Online sets: everyone, no one, every other member in the members map's order.
const onlineSets = (state: ChannelState): ((n: string) => boolean)[] => {
  const some = new Set([...state.members.keys()].filter((_n, i) => i % 2 === 0));
  return [() => true, () => false, (n) => some.has(n)];
};

// Plans repeat: each distinct plan's JSON is kept once.
const texts: string[] = [];
const textAt = new Map<string, number>();
const kinds: Record<string, number> = { place: 0, land: 0, held: 0, escalate: 0 };
const actionTexts = new Map<string, string>();
const keep = (plan: FlowAction[]): number => {
  for (const a of plan) {
    kinds[a.kind] = (kinds[a.kind] ?? 0) + 1;
    actionTexts.set(JSON.stringify(a), actionText(a));
  }
  const s = JSON.stringify(plan);
  let i = textAt.get(s);
  if (i === undefined) {
    i = texts.length;
    texts.push(s);
    textAt.set(s, i);
  }
  return i;
};

// Every rules × online × now plan, flattened in that order.
function plans(state: ChannelState, nows: number[]): number[] {
  const out: number[] = [];
  for (const rules of RULES) for (const online of onlineSets(state)) for (const now of nows) out.push(keep(planFlow(state, rules, online, now)));
  return out;
}
const heads = (state: ChannelState) => [...state.tasks.values()].map((t) => undef(gateHead(state, t)));

function folded(c: Case): ChannelState | null {
  if (!c.state) return null;
  try {
    return fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    return null;
  }
}
const lastTs = (ms: Message[]) => Math.max(0, ...ms.map((m) => m.rts ?? m.ts ?? 0));
const timesAfter = (base: number) => [base + 5 * MIN, base + 2 * HOUR, base + 40 * DAY];

// ---- every recorded state ----
const recorded: unknown[] = [];
const statesOf = new Map<number, ChannelState>();
cases.forEach((c, i) => {
  const state = folded(c);
  if (!state) return;
  statesOf.set(i, state);
  const nows = timesAfter(lastTs(c.messages));
  recorded.push({ case: i, nows, plans: plans(state, nows), rules: rulesOf(state), heads: heads(state) });
});

// ---- recorded states with asks, waits and flow notes patched in ----
// tests/flow_o_vectors.rs sets the same fields on the JSON state (a Map as its entries).
type Patch = Record<string, unknown>;
const patchesFor = (state: ChannelState, base: number): Patch[] => {
  const names = [...state.members.keys()];
  const owner = [...state.members.values()].find((m) => m.owner)?.name ?? "owner";
  const other = names.find((n) => n !== owner) ?? "stranger";
  const open = [...state.tasks.values()].filter((t) => t.state !== "done");
  const [t1 = 1, t2 = 2, t3 = 3] = open.map((t) => t.id);
  let k = 0;
  const ask = (seq: number, holds: number[], ts: number, x: Record<string, unknown> = {}) =>
    ({ v: 1, id: `f${seq}-${k++}`, from: other, to: [owner], kind: "ask", body: "Which one?", ts, seq, sigOk: true, holds, ...x }) as unknown as Message;
  const fact = (value: string, by: string) => new Map([...state.facts, ["flow", { key: "flow", value, by, ts: base, seq: 9 }]]);
  const waited = new Map(
    [...state.tasks].map(([id, t], j) => [
      id,
      j % 3 === 0
        ? { ...t, wait: { reason: `the deploy ${j}`, by: t.owner ?? other, seq: 50 + j, at: base - (j + 1) * 37 * MIN } }
        : j % 3 === 1
          ? { ...t, wait: { reason: "a window", by: other, seq: 60 + j, at: base - 3 * HOUR, until: base + (j - 2) * HOUR } }
          : t,
    ]),
  );
  return [
    { openAsks: [ask(900, [t1, 9999], base - 2 * HOUR), ask(800, [t1], base - 30 * MIN, { rts: base - 61 * MIN }), ask(950, [t2, t3], base - 7 * MIN)] },
    { tasks: waited },
    { tasks: waited, openAsks: [ask(5, [t2], base - 90 * MIN - 29_999)] },
    { facts: fact('{"mode":"on","place":true,"land":true,"limit":2,"gates":["smoke"],"escalate":7.5}', owner) },
    { facts: fact('{"mode":"on"}', other) },
    { facts: fact("mode: on", owner) },
  ];
};
const patched: unknown[] = [];
let picked = 0;
for (const [i, base] of statesOf) {
  if (base.members.size < 2 || base.tasks.size < 1 || i % 5 !== 0) continue;
  if (picked++ >= 80) break;
  const c = cases[i]!;
  const at = lastTs(c.messages);
  for (const patch of patchesFor(base, at)) {
    const state = folded(c)!;
    Object.assign(state, patch);
    const nows = timesAfter(at);
    patched.push({ case: i, patch: JSON.parse(json(patch)), nows, plans: plans(state, nows), rules: rulesOf(state), heads: heads(state) });
  }
}

// ---- made-up channels: the flow tests' scenarios, folded after every message ----
const T0 = Date.parse("2026-12-01T10:00:00Z");
const S = "1".repeat(40);
const S2 = "2".repeat(40);
type Name = "jon" | "owl" | "win" | "mac" | "ivy";
const ROSTER = (["jon", "owl", "win", "mac", "ivy"] as const).map((name, at) => ({
  name,
  pk: `pk-${name}`,
  owner: name === "jon",
  at,
  active: true,
  kind: name === "jon" ? "human" : "agent",
  ...(name === "owl" ? { role: "lead" } : {}),
}));
function channel() {
  const log: Message[] = [];
  const say = (from: Name, kind: string, body: string, extra: Record<string, unknown> = {}, ts = T0 + (log.length + 1) * 1000): Message => {
    const seq = log.length + 1;
    const m = { v: 1, id: `s${seq}`, from, kind, body, ts, ...extra, pk: `pk-${from}`, seq, rts: ts, sigOk: true } as unknown as Message;
    log.push(m);
    return m;
  };
  const ev = (from: Name, e: Record<string, unknown>, ts?: number) => say(from, "event", "", { ev: e }, ts);
  const add = (owner?: Name, x: Record<string, unknown> = {}) => ev("owl", { op: "task.add", title: "ship", ...(owner ? { owner } : {}), ...x }).seq;
  const github = (items: Record<string, unknown>[]) => ev("jon", { op: "github", items: items.map((i) => ({ repo: "o/r", at: log.length + 1, ...i })) });
  return { log, say, ev, add, github };
}
type Rules = { required: string[]; merge: string[] } | null;
function landingChannel(o: { opener?: Name | null; author?: string; rules?: Rules } = {}) {
  const c = channel();
  c.ev("jon", { op: "branch.prefix.set", prefix: "T" });
  const t = c.ev("owl", { op: "task.add", title: "ship", owner: "win", review: "mac", then: "merge" }).seq;
  c.ev("win", { op: "task.update", task: t, state: "doing" });
  c.github([{ event: "pull_request", action: "opened", number: 7, state: "open", branch: `T${t}-x`, sha: S, by: o.author ?? "win" }]);
  c.github([{ event: "check_run", sha: S, name: "build", run: 1, attempt: 1, status: "in_progress" }]);
  c.github([{ event: "check_run", sha: S, name: "build", run: 1, attempt: 1, status: "completed", conclusion: "success" }]);
  const rules = o.rules === undefined ? { required: ["build"], merge: ["squash"] } : o.rules;
  if (rules) c.ev("jon", { op: "github.rules", repo: "o/r", branch: "main", ...rules });
  if (o.opener === null) c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", at: S });
  else {
    c.ev(o.opener ?? "win", { op: "task.update", task: t, state: "review", at: S });
    c.ev("mac", { op: "task.update", task: t, state: "done", verdict: "approved", round: 1, at: S });
  }
  const gate = (by: Name, text: string) => c.ev(by, { op: "task.update", task: t, note: text });
  return { ...c, t, gate };
}
const scenarios: { name: string; log: Message[] }[] = [];
{
  const c = channel();
  c.add();
  c.add();
  c.add();
  c.add(undefined, { needs: ["gpu"] });
  scenarios.push({ name: "unowned work", log: c.log });
}
{
  const c = channel();
  const busy = c.add("win");
  c.ev("win", { op: "task.update", task: busy, state: "doing" });
  c.add();
  c.add("mac");
  c.add();
  scenarios.push({ name: "a busy agent", log: c.log });
}
{
  const c = channel();
  const parent = c.add("win");
  c.ev("win", { op: "task.update", task: parent, state: "doing" });
  c.ev("win", { op: "task.update", task: parent, state: "done" });
  const other = c.add("mac");
  c.ev("mac", { op: "task.update", task: other, state: "doing" });
  c.ev("mac", { op: "task.update", task: other, state: "done" });
  c.add(undefined, { from: parent });
  c.add(undefined, { from: other });
  c.add(undefined, { from: parent });
  c.add();
  scenarios.push({ name: "follow-ups with context", log: c.log });
}
{
  const c = channel();
  const t = c.add("win");
  c.ev("win", { op: "task.update", task: t, state: "doing" });
  c.say("win", "ask", "Which one?", { to: ["jon"], holds: [t] }, T0 + 1_000);
  c.say("mac", "ask", "And this?", { to: ["jon"], holds: [t] }, T0 + 30 * MIN);
  const u = c.add("mac");
  c.ev("mac", { op: "task.update", task: u, state: "doing" });
  c.say("mac", "ask", "Ship?", { to: ["jon"], holds: [u, t] }, T0 + 50 * MIN);
  scenarios.push({ name: "decisions held", log: c.log });
}
{
  const c = channel();
  const t = c.add("mac");
  c.ev("mac", { op: "task.update", task: t, state: "doing" });
  c.ev("mac", { op: "task.wait", task: t, reason: "the deploy" }, T0 + 1_000);
  const u = c.add("win");
  c.ev("win", { op: "task.update", task: u, state: "doing" });
  c.ev("win", { op: "task.wait", task: u, reason: "a window", until: T0 + 3 * HOUR }, T0 + 2_000);
  const d = c.add("ivy");
  c.ev("ivy", { op: "task.update", task: d, state: "doing" });
  c.ev("ivy", { op: "task.wait", task: d, reason: "done soon" }, T0 + 3_000);
  c.ev("ivy", { op: "task.update", task: d, state: "done" }, T0 + 4_000);
  scenarios.push({ name: "long waits", log: c.log });
}
{
  const l = landingChannel();
  l.gate("win", `gate smoke passed at ${S} in 3s (exit 0)`);
  l.gate("mac", `gate e2e passed at ${S}\tquick`);
  l.gate("mac", `gate smoke passed at ${S} in 3s (exit 0)`);
  l.gate("jon", `gate e2e failed at ${S}`);
  l.gate("jon", `gate e2e passed at ${S}x`);
  l.gate("jon", `gate e2e passed at ${S}`);
  l.github([{ event: "pull_request", action: "synchronize", number: 7, state: "open", branch: `T${l.t}-x`, sha: S2 }]);
  l.github([{ event: "check_run", sha: S2, name: "build", run: 2, attempt: 1, status: "completed", conclusion: "success" }]);
  l.ev("win", { op: "task.update", task: l.t, state: "review", at: S2 });
  l.ev("mac", { op: "task.update", task: l.t, state: "done", verdict: "approved", round: 2, at: S2 });
  l.gate("mac", "gate smoke passed in 3s (exit 0)");
  l.gate("mac", `gate smoke passed at ${S2} in 3s (exit 0)`);
  l.gate("ivy", `gate e2e passed at ${S2} (reported)`);
  l.gate("ivy", `gate e2e failed at ${S2} (exit 1)`);
  scenarios.push({ name: "gates", log: l.log });
}
for (const [name, o] of [
  ["opened by owl", { opener: "owl" }],
  ["opened by mac", { opener: "mac" }],
  ["approved in one event", { opener: null }],
  ["authored by owl", { author: "OWL" }],
  ["authored by the owner", { author: "jon" }],
  ["rules unread", { rules: null }],
  ["no required checks", { rules: { required: [], merge: ["squash"] } }],
  ["rebase only", { rules: { required: ["build"], merge: ["rebase"] } }],
  ["merge or rebase", { rules: { required: ["build", "lint"], merge: ["merge", "rebase"] } }],
  ["no merge method", { rules: { required: ["build"], merge: [] } }],
] as const) {
  const l = landingChannel(o as never);
  l.gate("owl", `gate smoke passed at ${S} (reported)`);
  l.gate("mac", `gate smoke passed at ${S} (reported)`);
  l.gate("jon", `gate smoke passed at ${S} (reported)`);
  l.gate("mac", `gate e2e passed at ${S} (reported)`);
  l.github([{ event: "check_run", sha: S, name: "build", run: 3, attempt: 1, status: "completed", conclusion: "failure" }]);
  scenarios.push({ name, log: l.log });
}
const made: unknown[] = [];
for (const s of scenarios) {
  for (let n = 1; n <= s.log.length; n++) {
    const log = s.log.slice(0, n);
    const at = lastTs(log) + 1000;
    const state = fold(structuredClone(log), ROSTER as never, at);
    const nows = [at, at + 90 * MIN, at + 40 * DAY];
    made.push({ name: `${s.name} after ${n}`, state: JSON.parse(json(state)), nows, plans: plans(state, nows), rules: rulesOf(state), heads: heads(state) });
  }
}

// ---- rule notes, gate notes ----
const notes = [
  "",
  "{}",
  "null",
  "[]",
  '"on"',
  "mode: on",
  '{"mode":"dry","place":true,"escalate":30}',
  '{"mode":"on","place":true,"land":true,"limit":10,"gates":["smoke","e2e.v2","a_b-c"],"escalate":5}',
  '{"mode":"fast"}',
  '{"mode":null,"limit":null,"gates":null,"escalate":null}',
  '{"place":null}',
  '{"land":"yes"}',
  '{"place":1}',
  '{"limit":0}',
  '{"limit":11}',
  '{"limit":2.5}',
  '{"limit":3.0}',
  '{"limit":"3"}',
  '{"gates":["Bad Name"]}',
  '{"gates":"smoke"}',
  '{"gates":[1]}',
  `{"gates":["${"a".repeat(40)}"]}`,
  `{"gates":["${"a".repeat(41)}"]}`,
  '{"gates":["-x"]}',
  '{"gates":["9.x"]}',
  '{"escalate":1}',
  '{"escalate":4.99}',
  '{"escalate":5.00001}',
  '{"escalate":7.5}',
  '{"escalate":1e20}',
  '{"escalate":1e14}',
  '{"escalate":153722867280912.94}',
  '{"escalate":"60"}',
  '{"mode":"on","mode":"dry"}',
  ' \n {"mode":"on"} \t',
  '{"mode":"on"} x',
  '{"mode":"ON"}',
  '{"limit":1,"extra":{"deep":[1,2]}}',
];
const parsed = notes.map((text) => ({ text, rules: parseRules(text) }));
const gateNotes = [
  ["smoke", true, S, " in 3s (exit 0)"],
  ["smoke", false, undefined, " (exit 1)"],
  ["e2e", true, "", ""],
  ["日本", false, "abc", "\nmore"],
] as const;
const gates = gateNotes.map(([name, ok, head, rest]) => ({ name, ok, head: undef(head), rest, note: gateNote(name, ok, head, rest) }));

const text = JSON.stringify({ rules: RULES, texts, recorded, patched, made, parsed, gates, actions: [...actionTexts] });
await Bun.write(new URL("flow_o.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(text), { level: 9 }));
console.log(
  `recorded ${recorded.length}, patched ${patched.length}, made ${made.length}; ${texts.length} distinct plans; actions ${JSON.stringify(kinds)}; ${text.length} bytes raw`,
);
