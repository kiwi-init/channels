// Writes status_m.json.gz: what the TypeScript `kiwi status` and `kiwi since` views say
// (formatStatus, statusJson in format.ts; seqAt, sinceOf, sinceLines in since.ts), over
// every channel state recorded in fold.json.gz, for several seats each (the lead, an agent,
// a person, the owner, a non-member), at several times, with and without presence (seats
// listening, unreachable, unarmed, running, idle, a guest that isn't a member), local seat notes,
// unread counts and --all; then over states with a hold, compaction, standby leads, leases,
// settings and memory facts, hand-overs and asks of every kind patched in.
// tests/status_m_vectors.rs reads each case's messages and state from fold.json.gz, applies
// the same patches, and must answer the same; statusJson must match byte for byte.
// Run from the repo root: bun rust/kiwi-core/vectors/status_m.ts
// statusJson reads Date.now(); the script pins it to each case's `now`.
import { fold } from "../../../packages/core/src/state/fold.ts";
import { formatStatus, statusJson, type Snapshot } from "../../../packages/core/src/format.ts";
import { seqAt, sinceLines, sinceOf } from "../../../packages/core/src/since.ts";
import { handedOver } from "../../../packages/core/src/state/asks.ts";
import type { ChannelState } from "../../../packages/core/src/state.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";

type Case = { test: string; messages: Message[]; roster: never; now: number; roomsFloor: never; guardFloor: never; state?: unknown };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const MIN = 60_000;
const HOUR = 60 * MIN;
const THROWS = "(throws)";
const json = (x: unknown): string => JSON.stringify(x, (_k, v) => (v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v] : v));
const realNow = Date.now;
const at = <T>(now: number, f: () => T): T => {
  Date.now = () => now;
  try {
    return f();
  } finally {
    Date.now = realNow;
  }
};
const tryIt = (f: () => string): string => {
  try {
    return f();
  } catch {
    return THROWS;
  }
};

// Long outputs repeat across seats and times: each distinct text is kept once.
const texts: string[] = [];
const textAt = new Map<string, number>();
const keep = (s: string): number => {
  let i = textAt.get(s);
  if (i === undefined) {
    i = texts.length;
    texts.push(s);
    textAt.set(s, i);
  }
  return i;
};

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
  const agent = ms.find((m) => m.kind !== "human" && !m.owner && m.name !== state.lead)?.name;
  const sponsored = ms.find((m) => m.sponsor && m.kind !== "human" && m.name !== agent)?.name;
  const human = ms.find((m) => m.kind === "human" && !m.owner)?.name;
  const owner = ms.find((m) => m.owner)?.name;
  const named = [state.lead, agent, sponsored, human, owner, ms[0]?.name].filter((x): x is string => !!x);
  return [...new Set([...named.slice(0, 5), "nobody"])];
}

type Online = Snapshot["online"] extends Map<string, infer V> ? V & Record<string, unknown> : never;
// Presence for some of the channel's seats (and a guest that isn't one), of every kind.
function presence(state: ChannelState, now: number, flip: boolean): Map<string, Online> {
  const names = [...state.members.keys()];
  if (flip) names.reverse();
  const shapes: Online[] = [
    { client: "daemon", reach: "listening", wake: "hooks", readAt: now - 90_000 },
    { client: "daemon", reach: "unreachable", wake: "listener", unarmed: { since: now - 10 * MIN, why: "no hook\nfired ‮yet" }, untaken: { since: now - 2 * HOUR, why: "busy" } },
    { client: "tail", role: "lead" },
    { client: "daemon", reach: "running", wake: "bogus" as never, unarmed: { since: now - MIN, why: "x" } },
    { client: "daemon", reach: "running", activity: { state: "idle", limit: "Stopped by\nthe \u202epolicy" } },
    { client: "daemon", reach: "running", activity: { state: "idle" } },
    { client: "daemon", reach: "unreachable" },
    { client: "daemon", wake: "codex-queue", readAt: now + 5_000 },
    { client: "daemon", reach: "unreachable", wake: "pi-extension" },
    { client: `mcp\u001b${"m".repeat(50)}` },
  ];
  const out = new Map<string, Online>();
  names.slice(0, flip ? 3 : shapes.length).forEach((n, k) => out.set(n, shapes[(k + (flip ? 3 : 0)) % shapes.length]!));
  out.set("ghost", { client: "mcp" });
  return out;
}

const notesFor = (state: ChannelState): Map<string, string> => {
  const names = [...state.members.keys()];
  return new Map([
    [names.at(-1) ?? "x", "seat on this Mac \u001b[2J; quiet"],
    [names[1] ?? "y", ""],
    ["ghost2", "x"],
  ]);
};

interface Opts {
  online: number; // 0: none, 1: presence, 2: presence flipped
  notes: boolean;
  unread: number;
  all: boolean;
}
const OPTS: Opts[] = [
  { online: 0, notes: false, unread: 0, all: false },
  { online: 1, notes: true, unread: 3, all: true },
  { online: 2, notes: false, unread: 0, all: false },
  { online: 0, notes: true, unread: 1, all: true },
];

function onlineOf(state: ChannelState, o: Opts, now: number): Map<string, Online> {
  return o.online === 0 ? new Map() : presence(state, now, o.online === 2);
}

// The views for `state`: each seat once at each time, the options turning with them.
function views(state: ChannelState, mes: string[], nows: number[], salt: number) {
  const status: unknown[] = [];
  mes.forEach((me, k) =>
    nows.forEach((now, j) => {
      const o = OPTS[(salt + k + j) % OPTS.length]!;
      const online = onlineOf(state, o, now);
      const localSeatNotes = o.notes ? notesFor(state) : undefined;
      const snap = { alias: "dev", check: "kiwi/review/test", me, state, online, localSeatNotes, unread: o.unread, now, all: o.all };
      status.push([me, now, OPTS.indexOf(o), keep(tryIt(() => formatStatus(snap)))]);
    }),
  );
  const jsons = mes.slice(0, 3).map((me, k) => {
    const now = nows[k % nows.length]!;
    const o = OPTS[(salt + k) % OPTS.length]!;
    const online = onlineOf(state, o, now);
    return [me, now, OPTS.indexOf(o), keep(tryIt(() => at(now, () => json(statusJson({ alias: "dev", me, state, online, unread: o.unread })))))];
  });
  return { status, json: jsons };
}

function sinceViews(state: ChannelState, messages: Message[], nows: number[]) {
  const head = messages.at(-1)?.seq ?? 0;
  const times = messages.map((m) => m.rts ?? m.ts).filter((x) => typeof x === "number");
  const lo = times.length ? Math.min(...times) : 0;
  const hi = times.length ? Math.max(...times) : 0;
  const ats = [...new Set([-1, 0, lo, lo + 1, Math.floor((lo + hi) / 2), hi, hi + 1])];
  const froms = [...new Set([0, Math.floor(head / 2), head, seqAt(messages, Math.floor((lo + hi) / 2)), 3])];
  return {
    seqAt: ats.map((a) => [a, seqAt(messages, a)]),
    since: froms.flatMap((from, k) =>
      nows.slice(0, 2).map((now) => {
        const label = k % 2 ? "2h" : `#${from} ‮x`;
        try {
          const s = sinceOf(state, messages, from, now);
          return [from, now, s, sinceLines(s, label), label];
        } catch {
          return [from, now, THROWS, THROWS, label];
        }
      }),
    ),
  };
}

// ---- every recorded state ----
const recorded: unknown[] = [];
const statesOf = new Map<number, ChannelState>();
cases.forEach((c, i) => {
  const state = folded(c);
  if (!state) return;
  statesOf.set(i, state);
  const base = Math.max(0, ...c.messages.map((m) => m.rts ?? m.ts ?? 0));
  // Two times a state: soon after its last message, and a day or nine days on.
  const nows = [base + 5 * MIN, base + (i % 2 ? 26 * HOUR : 9 * 24 * HOUR)];
  recorded.push({ case: i, ...views(state, seats(state), nows, i), ...sinceViews(state, c.messages, [base + 5 * MIN, base + 26 * HOUR]) });
});

// ---- recorded states with fields patched in ----
// tests/status_m_vectors.rs sets the same fields on the JSON state (a Map as its entries).
const T0 = Date.parse("2026-12-01T10:00:00Z");
const LONG = `${"word ".repeat(80)}éçü 日本語 🙂‍↔️ \u001b[2J‮trap`;
type Patch = Record<string, unknown>;
const asksFor = (lead: string, a: string, b: string, h: string | undefined, tasks: number[]): Message[] => {
  let k = 0;
  const ask = (seq: number, from: string, to: string[] | undefined, body: string, x: Record<string, unknown> = {}) =>
    ({ v: 1, id: `h${seq}-${k++}`, from, ...(to ? { to } : {}), kind: "ask", body, ts: T0 - seq * MIN, seq, sigOk: true, ...x }) as unknown as Message;
  const look = (from: string) => handedOver(from, "Which look?", { choices: ["A: glass", `B: ${"flat ".repeat(30)}`], holds: ["T7", "x", "#12", "T"], decision: "taste", area: 'web "ui"' });
  const sign = (from: string) => handedOver(from, "Sign the build", { holds: ["T8"], step: { why: "the release waits", needsPerson: "the key is on a Mac" } });
  const [t1 = 1, t2 = 2] = tasks;
  return [
    ask(30, b, [lead, a], sign(b)),
    ask(12, a, [lead], look(a), { rts: T0 - 200 * MIN }),
    ask(20, b, [lead], "Ship it?", { kind: "blocking", holds: [t1, 9999] }),
    ask(25, "otter", [lead, a], look("wren")),
    ask(40, b, [a], look(b), { esc: true }),
    ask(41, lead, [a], look(lead), { decision: "taste", task: t2 }),
    ask(42, a, h ? [h] : ["*"], `Which one?\n${LONG}`, { esc: true, holds: [t1, t2] }),
    ask(43, b, undefined, "anyone?", { step: { why: "w", needsPerson: "n" } }),
    ask(44, a, [], "empty to", { permission: { tool: "x" } }),
    ask(45, b, ["*"], "all of you", { handoff: { url: "https://x.example", vendor: "x", expiresAt: T0 } }),
    ask(46, lead, h ? [h, b] : [b], "to people", { kind: "blocking", decision: "" }),
  ];
};
const patchesFor = (state: ChannelState): Patch[] => {
  const names = [...state.members.keys()];
  const [a = "ana", b = "bo"] = names.filter((n) => n !== state.lead);
  const lead = state.lead ?? a;
  const h = [...state.members.values()].find((m) => m.kind === "human")?.name;
  const tasks = [...state.tasks.keys()];
  const lease = (name: string, holder: string | undefined, queue: string[], note?: string) => [
    name,
    { name, ...(holder ? { holder } : {}), since: T0 - HOUR, until: T0 + 20 * MIN, ...(note !== undefined ? { note } : {}), queue: queue.map((n, k) => ({ name: n, ttl: HOUR, joined: T0, ...(k ? { task: tasks[0] ?? 3 } : {}) })) },
  ];
  const fact = (key: string, value: string, by = a) => [key, { key, value, by, ts: T0 - 3 * HOUR, seq: 5 }];
  return [
    {
      hold: { by: "owner", at: T0, note: LONG },
      compact: { summary: `Earlier:\n${LONG}`, through: 40, by: `own\u001ber`, at: T0, seq: 41 },
      standbys: new Map([
        ["zed", { since: 3, by: lead }],
        ["Ann", { since: 4, by: lead }],
      ]),
      charter: { text: "Ship v2.\r\nNothing in prod.", by: "owner", at: T0 },
      repos: ["ojow/channels", "ojow/site"],
      // A repo whose rules still require the retired review check.
      github: { ...state.github, rules: new Map([...state.github.rules, ["ojow/channels", { repo: "ojow/channels", branch: "main", required: ["ci", "kiwi/review/test"], merge: ["squash"], seq: 1 }]]) },
      tapToAnswer: true,
      reviewReset: true,
    },
    {
      hold: { by: "x", at: 0 },
      leases: new Map([lease("build.cmd", a, [b, lead], `cargo test\n${LONG}`), lease("deploy", undefined, [a]), lease("Alpha", b, [], ""), lease("zeta", lead, [a, b, "gone"])]),
      facts: new Map([
        fact("setting.review", "on\nsecond line\r\nthird"),
        fact("setting.a", "", b),
        fact("memory.deploy", `How we deploy.\n${LONG}`),
        fact("memory.zz", "short"),
        fact("plain", "not shown"),
        fact("Setting.x", "odd case"),
      ]),
    },
    { openAsks: asksFor(lead, a, b, h, tasks) },
    { lead: a, homeLead: lead, duty: { lead: a, since: 3, by: lead }, quietMs: 60_000 },
    { lead: null, homeLead: null, duty: null, quietMs: 1 },
  ];
};
const patched: unknown[] = [];
let picked = 0;
for (const [i, base] of statesOf) {
  if (base.members.size < 2 || (i % 31 !== 0 && !(base.tasks.size > 3 && i % 7 === 0))) continue;
  if (picked++ >= 45) break;
  const c = cases[i]!;
  for (const patch of patchesFor(base)) {
    const state = folded(c)!;
    Object.assign(state, patch);
    const mes = [...new Set([...seats(state), ...state.openAsks.map((x) => x.from)])].slice(0, 7);
    const now = T0 + 2 * MIN;
    patched.push({ case: i, patch: JSON.parse(json(patch)), ...views(state, mes, [now, now + 30 * HOUR], i), ...sinceViews(state, c.messages, [now]) });
  }
}

const text = JSON.stringify({ texts, recorded, patched });
await Bun.write(new URL("status_m.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(text), { level: 9 }));
const count = (xs: unknown[], f: (x: never) => number) => xs.reduce<number>((n, x) => n + f(x as never), 0);
console.log(
  `recorded ${recorded.length} states, ${count(recorded, (r: { status: unknown[] }) => r.status.length)} status, ${count(recorded, (r: { json: unknown[] }) => r.json.length)} json, ${count(recorded, (r: { since: unknown[] }) => r.since.length)} since; patched ${patched.length}; ${texts.length} distinct texts; ${text.length} bytes raw`,
);
