// Writes wants_j.json.gz: which messages the TypeScript `wants` lets through to a seat
// (src/agent/wants.ts), with `narrows` and `waitingTask`, and the helpers it leans on
// (`isDirectedAt`, `isForAgent`, `namesOffDutyLead`, `offDutyLeads`). Every message recorded
// in fold.json.gz is delivered to several seats (the lead, agents, a human, the owner of a
// task waiting on its verdict, a non-member) under a set of Delivery values, over the
// recorded state and with no state; then over states with a lead hand-over patched in, and
// made-up messages (roles, broadcasts, room events with member lists, odd event fields).
// tests/wants_j_vectors.rs reads each case's messages and state from fold.json.gz, applies
// the same patches, and must answer the same.
// Run from the repo root: bun rust/kiwi-core/vectors/wants_j.ts
// client.ts and duty.ts come through @kiwi/core, as wants.ts imports them, so their
// dependencies resolve from the installed workspace.
import { fold } from "../../../packages/core/src/state/fold.ts";
import { isDirectedAt, isForAgent } from "@kiwi/core/client.ts";
import { namesOffDutyLead, offDutyLeads } from "@kiwi/core/duty.ts";
import type { ChannelState } from "../../../packages/core/src/state.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";
import { narrows, waitingTask, wants } from "../../../src/agent/wants.ts";
import type { Delivery } from "../../../src/agent/shared.ts";

type Case = { test: string; messages: Message[]; roster: never; now: number; roomsFloor: never; guardFloor: never; state?: unknown };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const undef = <T>(x: T | undefined | null): T | null => (x === undefined ? null : x);
// A `re` Rust reads differently (not an array of whole numbers) is left out.
const oddRe = (m: Message): boolean => m.re !== undefined && !(Array.isArray(m.re) && m.re.every((n) => Number.isSafeInteger(n)));
const bit = (f: () => boolean): string => {
  try {
    return f() ? "1" : "0";
  } catch {
    return "x";
  }
};
const bits = <T>(xs: readonly T[], f: (x: T) => boolean): string => xs.map((x) => bit(() => f(x))).join("");

function folded(c: Case): ChannelState | null {
  if (!c.state) return null;
  try {
    return fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    return null;
  }
}

function seats(state: ChannelState): string[] {
  const ms = [...state.members.values()];
  const agents = ms.filter((m) => m.kind === "agent" && m.name !== state.lead).map((m) => m.name);
  const human = ms.find((m) => m.kind === "human")?.name;
  const waiter = ms.find((m) => waitingTask(state, m.name) !== undefined)?.name;
  const lead = state.lead ?? ms[0]?.name;
  return [...new Set([lead, ...agents.slice(0, 2), human, waiter, "nobody"].filter((x): x is string => !!x))];
}

function deliveries(state: ChannelState | null, messages: readonly Message[]): Delivery[] {
  const inThread = state ? [...state.threadOf.keys()][0] : undefined;
  const thread = inThread ?? messages[Math.floor(messages.length / 2)]?.seq ?? 1;
  const room = (state ? [...state.rooms.keys()].find((r) => r !== "general") : undefined) ?? "side";
  return [
    {},
    { all: true },
    { chat: true },
    { forMe: true },
    { thread },
    { room },
    { room: "general" },
    { loop: true },
    { loop: true, chat: true },
    { loop: true, forMe: true },
    { forMe: true, room },
    { all: true, room },
    { chat: true, room },
    { thread, loop: true },
  ];
}

// One string per message: a character per (seat, delivery), seat-major; "x" where TS threw.
const view = (m: Message, mes: readonly string[], ds: readonly Delivery[], state: ChannelState | null): string =>
  mes.map((me) => bits(ds, (d) => wants(me, m, state, d))).join("");

const offOf = (state: ChannelState, m: Message): boolean | null => {
  try {
    return namesOffDutyLead(state, m);
  } catch {
    return null;
  }
};

function caseView(state: ChannelState, messages: readonly (Message | null)[], withNull: boolean) {
  const mes = seats(state);
  const ds = deliveries(state, messages.filter((m): m is Message => !!m));
  return {
    mes,
    ds,
    waiting: mes.map((me) => undef(waitingTask(state, me))),
    offDuty: offDutyLeads(state),
    msgs: messages.map((m, at) =>
      !m
        ? null
        : {
            at,
            s: view(m, mes, ds, state),
            ...(withNull ? { n: view(m, mes, ds, null), dir: bits(mes, (me) => isDirectedAt(m, me)), for: bits(mes, (me) => isForAgent(m, me)) } : {}),
            off: offOf(state, m),
          },
    ),
  };
}

// ---- every recorded message, over its recorded state and with none ----
const recorded: unknown[] = [];
const statesOf = new Map<number, ChannelState>();
cases.forEach((c, i) => {
  const state = folded(c);
  if (!state) return;
  statesOf.set(i, state);
  recorded.push({ case: i, ...caseView(state, c.messages.map((m) => (oddRe(m) ? null : m)), true) });
});

// ---- recorded states with a lead hand-over patched in ----
// tests/wants_j_vectors.rs sets the same fields on the JSON state.
type Patch = Record<string, unknown>;
const patchesFor = (state: ChannelState): Patch[] => {
  const names = [...state.members.keys()];
  const [a = "ana", b = "bo"] = names.filter((n) => n !== state.lead);
  const lead = state.lead ?? a;
  return [
    { lead: a, homeLead: lead, duty: { lead: a, since: 1, by: lead } },
    { lead: b, homeLead: lead, duty: { lead: b, since: 1, by: a }, offDuty: { left: [[a, 1], [lead, 2]], notes: [] } },
    { lead: lead, homeLead: "", duty: { lead: lead, since: 1, by: lead }, offDuty: { left: [[b, 3]], notes: [] } },
    { lead: null, homeLead: a, duty: null },
  ];
};
const patched: unknown[] = [];
let picked = 0;
for (const [i] of statesOf) {
  const c = cases[i]!;
  const base = statesOf.get(i)!;
  if (base.members.size < 3 || i % 11 !== 0) continue;
  if (picked++ >= 60) break;
  for (const patch of patchesFor(base)) {
    const state = folded(c)!;
    Object.assign(state, patch);
    patched.push({ case: i, patch, ...caseView(state, c.messages.map((m) => (oddRe(m) || m.kind === "event" ? null : m)), false) });
  }
}

// ---- made-up messages ----
const T0 = Date.parse("2026-12-01T10:00:00Z");
let seq = 900_000;
const msg = (x: Record<string, unknown>): Message => ({ v: 1, id: `m${seq}`, from: "ana", kind: "msg", body: "hi", ts: T0, seq: seq++, sigOk: true, ...x }) as unknown as Message;
const madeFor = (names: string[]): Message[] => {
  const [p = "ana", q = "bo", r = "cy"] = names;
  return [
    msg({}),
    msg({ from: p, to: ["*"] }),
    msg({ from: p, to: [] }),
    msg({ from: p, to: [q] }),
    msg({ from: p, to: ["role:builder"] }),
    msg({ from: p, to: ["role: Lead "] }),
    msg({ from: p, to: ["role:reviewer", r] }),
    msg({ from: p, to: ["role:"] }),
    msg({ from: p, body: `@${q} and @${r.toUpperCase()} look` }),
    msg({ from: p, kind: "ask", body: "which?" }),
    msg({ from: p, kind: "blocking", body: "stuck", to: [q] }),
    msg({ from: p, kind: "ask", body: "which?", to: ["*"] }),
    msg({ from: p, room: "side" }),
    msg({ from: p, room: "" }),
    msg({ from: p, dm: true, to: [q], body: `@${r}` }),
    msg({ from: p, re: [1], body: "reply" }),
    msg({ from: p, kind: "event", body: "", ev: { op: "hello", about: "x" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "room.create", id: "z", name: "z", members: [{ name: q, pk: "k" }] } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "room.create", id: "z", name: "z", members: [] } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "room.members", id: "z", name: "z", members: [{ name: r, pk: "k" }, { pk: "k" }, { name: 5 }] } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "room.rename", id: "z", name: "y" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "charter.set", text: "x" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "repos.set", repos: [] } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "hold.set", on: true } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "task.update", task: 1, note: "n" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "task.update", task: "1", note: "n" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "task.update", task: 2.0, note: "n" }, to: [q] }),
    msg({ from: p, kind: "event", body: "", ev: { op: "spec.approve", ask: 1 } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "spec.result", ask: 1, verdict: "back" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "spec.set", ask: "1", text: "x" } }),
    msg({ from: p, kind: "event", body: "", ev: { op: "no.such" }, to: ["role:lead"] }),
    msg({ from: p, kind: "event", body: "" }),
  ];
};
const made: unknown[] = [];
const picks: [number | null, ChannelState | null][] = [[null, null]];
for (const [i, s] of statesOf) {
  if (picks.length >= 25) break;
  if (s.members.size >= 3 && i % 5 === 0) picks.push([i, s]);
}
for (const [i, state] of picks) {
  const names = state ? seats(state).filter((n) => n !== "nobody") : ["ana", "bo", "cy"];
  const ms = madeFor(names);
  const mes = state ? seats(state) : ["ana", "bo", "cy", "nobody"];
  const ds = deliveries(state, ms);
  made.push({ case: i, mes, ds, msgs: ms.map((m) => ({ m, s: view(m, mes, ds, state), off: state ? offOf(state, m) : null })) });
}

const all: Delivery[] = [{}, { all: true }, { chat: true }, { forMe: true }, { thread: 0 }, { thread: 3 }, { room: "" }, { room: "x" }, { loop: true }, { forMe: false }, { chat: true, all: true }];
const narrowed = all.map((d) => [d, narrows(d)]);

const text = JSON.stringify({ recorded, patched, made, narrowed });
await Bun.write(new URL("wants_j.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(text), { level: 9 }));
const count = (xs: unknown[]) =>
  xs.reduce<number>((n, x) => n + (x as { msgs: ({ s: string; n?: string } | null)[] }).msgs.reduce((k, m) => k + (m ? m.s.length + (m.n?.length ?? 0) : 0), 0), 0);
console.log(`recorded ${recorded.length} states, ${count(recorded)} wants; patched ${patched.length}, ${count(patched)} wants; made ${made.length}, ${count(made)} wants; ${text.length} bytes raw`);
