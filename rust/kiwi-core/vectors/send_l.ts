// Writes send_l.json.gz: what the TypeScript send() builds or refuses before it signs
// (packages/core/src/client/send.ts), malformationOf / wellFormed over good and broken
// payloads, wellFormedAfter, wellFormedSendId, decisionNeedsStep, the agent session's mayI
// refusals and confirm()'s "not accepted" line (src/agent/messaging.ts).
// tests/send_l_vectors.rs must answer the same. Run from the repo root:
// bun rust/kiwi-core/vectors/send_l.ts
//
// send() runs for real with the relay stubbed out: send.ts is loaded with its sign line
// replaced by `return payload`, so a case ends with the payload it would sign or the
// Rejected it throws first. Date.now and crypto.randomUUID are fixed. Every room is known
// (the daemon checks rooms itself). Options come from every message recorded in fold.json.gz
// (as sent, with esc added, with kind left out, and with fields dropped) and from a seeded
// sweep over every option's values, good and bad.
import * as Effect from "effect/Effect";
import { fold } from "../../../packages/core/src/state/fold.ts";
import type { ChannelState } from "../../../packages/core/src/state.ts";
import type { Message } from "../../../packages/core/src/protocol.ts";

const MARK = "const signed = yield* Effect.promise(() => sign(this.ch.identity, payload));";
Bun.plugin({
  name: "stop-at-payload",
  setup(build) {
    build.onLoad({ filter: /client\/send\.ts$/ }, async ({ path }) => {
      const text = await Bun.file(path).text();
      if (!text.includes(MARK)) throw new Error("send.ts changed: no sign line to stop at");
      return { contents: text.replace(MARK, "return payload as never;"), loader: "ts" };
    });
  },
});
const { ChannelSending } = (await import("@kiwi/core/client/send.ts")) as typeof import("../../../packages/core/src/client/send.ts");
const P = (await import("@kiwi/core/protocol.ts")) as typeof import("../../../packages/core/src/protocol.ts");
const S = (await import("@kiwi/core/client/send-checks.ts")) as typeof import("../../../packages/core/src/client/send-checks.ts");
const { malformationOf, wellFormed } = (await import("@kiwi/core/protocol-checks.ts")) as typeof import("../../../packages/core/src/protocol-checks.ts");
const { SessionMessaging } = (await import("../../../src/agent/messaging.ts")) as typeof import("../../../src/agent/messaging.ts");

type Case = { test: string; messages: Message[]; roster: never; now: number; roomsFloor: never; guardFloor: never; state?: unknown };
const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const ID = "00000000-0000-4000-8000-000000000000";
const TS = 1_765_000_000_000;
Date.now = () => TS;
crypto.randomUUID = () => ID as never;

// ---- send() ----

const sending = (me: string) =>
  new ChannelSending({ name: me, publicRooms: { has: () => true, add() {} }, memberRooms: new Map(), roomNow: new Map() } as never, {} as never, {} as never, {} as never);

async function send(me: string, body: string, opts: Record<string, unknown>): Promise<{ payload: unknown } | { rejected: string }> {
  const exit = (await Effect.runPromiseExit(sending(me).fx.send(body, structuredClone(opts)) as never)) as unknown as { _tag: string; value?: unknown; cause?: unknown };
  if (exit._tag === "Success") return { payload: exit.value };
  const err = (exit.cause as { reasons: { error?: { _tag?: string; message?: string } }[] }).reasons[0]?.error;
  if (err?._tag !== "Rejected" || typeof err.message !== "string") throw new Error(`not a refusal: ${JSON.stringify(exit)}`);
  return { rejected: err.message };
}

const isStrs = (x: unknown) => Array.isArray(x) && x.every((y) => typeof y === "string");
const isInts = (x: unknown) => Array.isArray(x) && x.every((y) => Number.isSafeInteger(y));
const OBJ = ["ev", "handoff", "step", "stepReply", "check", "permission", "perm", "settled", "block"];
// Options whose types the Rust SendOptions holds (TS takes them on trust).
function fits(o: Record<string, unknown>): boolean {
  const ok: Record<string, (x: unknown) => boolean> = {
    to: isStrs,
    kind: (x) => typeof x === "string",
    re: isInts,
    files: Array.isArray,
    room: (x) => typeof x === "string",
    esc: (x) => typeof x === "boolean",
    choices: isStrs,
    holds: isInts,
    decision: (x) => typeof x === "string",
    area: (x) => typeof x === "string",
    id: (x) => typeof x === "string",
    cid: (x) => typeof x === "string",
    task: Number.isSafeInteger,
    dm: (x) => typeof x === "boolean",
    side: (x) => typeof x === "boolean",
    pick: (x) => typeof x === "boolean",
    wake: isStrs,
    free: isStrs,
    occurrence: (x) => typeof x === "string",
    slot: (x) => !!x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" && Number.isSafeInteger((x as { ttl?: unknown }).ttl),
    after: (x) => !!x && typeof x === "object" && Object.keys(x).length === 2 && Number.isSafeInteger((x as { head?: unknown }).head) && Number.isSafeInteger((x as { at?: unknown }).at),
  };
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null) return false;
    if (OBJ.includes(k)) continue;
    if (!ok[k]?.(v)) return false;
  }
  return true;
}

const FIELDS = ["to", "kind", "re", "ev", "files", "room", "esc", "handoff", "choices", "holds", "decision", "area", "step", "stepReply", "check", "permission", "perm", "settled", "task", "dm", "side", "pick", "block"];
const derive = (m: Record<string, unknown>, withId: boolean): Record<string, unknown> => {
  const o: Record<string, unknown> = {};
  for (const k of FIELDS) if (m[k] !== undefined) o[k] = m[k];
  if (withId && m.id !== undefined) o.id = m.id;
  return o;
};

type Out = { payload: unknown } | { rejected: string };
// Made-up cases carry their options; recorded ones name the message and the variation.
const sends: { me: string; body: string; opts: Record<string, unknown>; out: Out }[] = [];
const recorded: { at: [number, number]; withId: boolean; variant: string; out: Out }[] = [];
const seen = new Set<string>();
let skipped = 0;
async function run(me: string, body: string, opts: Record<string, unknown>): Promise<Out | null> {
  if (!fits(opts)) return void skipped++, null;
  const key = JSON.stringify([me, body, opts]);
  if (seen.has(key)) return null;
  seen.add(key);
  return await send(me, body, opts);
}
async function sendCase(me: string, body: string, opts: Record<string, unknown>) {
  const out = await run(me, body, opts);
  if (out) sends.push({ me, body, opts, out });
}

// Every recorded message, as options, and a few variations on it (as recordedOptions in
// tests/send_l_vectors.rs).
const VARIANTS: Record<string, (o: Record<string, unknown>) => Record<string, unknown> | null> = {
  as: (o) => o,
  esc: (o) => ({ ...o, esc: true }),
  nokind: ({ kind: _k, ...o }) => o,
  noev: ({ ev, ...o }) => (ev === undefined ? null : o),
  nore: ({ re, ...o }) => (re === undefined ? null : o),
};
let nth = 0;
for (const [ci, c] of cases.entries()) {
  for (const [mi, m] of (c.messages as unknown as Record<string, unknown>[]).entries()) {
    if (typeof m.body !== "string") continue;
    const me = typeof m.from === "string" ? m.from : "dev";
    const withId = nth++ % 2 === 0;
    const o = derive(m, withId);
    for (const [variant, f] of Object.entries(VARIANTS)) {
      const opts = f(o);
      const out = opts && (await run(me, m.body, opts));
      if (out) recorded.push({ at: [ci, mi], withId, variant, out });
    }
  }
}

// A seeded sweep over the options, good values and bad.
let seed = 7;
const rand = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const file = { name: "notes.txt", mime: "text/plain", size: 12, pieces: [{ id: "f".repeat(64), key: "k", size: 12 }] };
const handoff = { url: "https://example.com/tab", vendor: "example.com", expiresAt: 1_797_373_752_564 };
const step = { why: "CI has none", needsPerson: "eyes", do: ["Open the app"] };
const check = { phase: "pre-ship", decider: "ana", artifact: { kind: "pr", repo: "o/r", pr: 1796, sha: "a".repeat(40) } };
const permission = { tool: "Bash", command: "ls", cwd: "/", nonce: "n51", expiresAt: 1_700_001_258_568, canAllow: true };
const VALUES: Record<string, readonly unknown[]> = {
  to: [["ana"], ["ana", "bo"], [], ["*"], Array.from({ length: 51 }, (_, i) => `p${i}`), ["x".repeat(513)]],
  kind: ["msg", "ask", "blocking", "status", "done", "ack", "event", "nope", ""],
  re: [[3], [1, 2], [], [-1], Array.from({ length: 21 }, (_, i) => i + 1)],
  ev: [
    { op: "hello" },
    { op: "task.add", title: "Fix the thing" },
    { op: "task.add", title: "x".repeat(501) },
    { op: "task.add" },
    { op: "future.thing", x: 1 },
    { op: "Not An Op!" },
    { op: "task.landed", task: 1, step: "s1", note: "two\nlines" },
    { op: "hello", role: 5 },
    { op: "fact.set", key: "k", value: "x".repeat(4001) },
    5,
    "text",
  ],
  files: [[file], [], Array.from({ length: 9 }, () => file), [{ name: "x" }]],
  room: ["general", "r1", "", "Not A Room!", "x".repeat(70)],
  esc: [true, false],
  handoff: [handoff, { ...handoff, url: "http://example.com" }, {}, { ...handoff, vendor: "x".repeat(41) }],
  choices: [["A: everyone", "B: behind a setting"], ["Done", "Not yet"], ["A: Done — purged", "B: Not yet — no access"], ["one"], ["a", "A"], ["a\nb", "c"], [], ["x".repeat(201), "y"]],
  holds: [[1], [1, 2], [], [0], Array.from({ length: 21 }, (_, i) => i + 1)],
  decision: ["taste", "intent", "pick", ""],
  area: ["infra", "", " padded", "x".repeat(41), "two\nlines"],
  step: [step, { why: "x" }, { ...step, do: [] }, { why: "only a person can", needsPerson: "plug in the phone", links: ["https://example.com"] }],
  stepReply: [{ outcome: "done" }, { outcome: "done", output: "ok" }, { outcome: "cant", reason: "no access" }, { outcome: "cant" }, {}],
  check: [check, {}],
  permission: [permission, {}],
  perm: [{ ask: "n51", by: "jow", of: "win", allow: true }, {}],
  settled: ["terminal", "nope"],
  task: [3, 0, -2],
  dm: [true, false],
  side: [true, false],
  pick: [true, false],
  block: [{ th: "A".repeat(22), id: "B".repeat(22) }, { th: "t1", id: "b1" }],
  id: ["m-1", "", "x".repeat(100), "x".repeat(101)],
  cid: ["abcdefghijklmnop", "short", "x".repeat(64), "x".repeat(65), "has space in it!!"],
  after: [{ head: 3, at: 1_765_000_000_000 }, { head: -1, at: 0 }, { head: 0, at: -5 }, { head: 2 ** 53, at: 1 }],
  slot: [{ name: "s", ttl: 60_000 }],
  wake: [["ana"]],
  free: [["s"]],
  occurrence: ["o1"],
};
const BODIES = ["hi", "", "two\nlines", "x".repeat(100_000), "x".repeat(100_001), "😀".repeat(50_001)];
const KEYS = Object.keys(VALUES);
for (let i = 0; i < 6000; i++) {
  const o: Record<string, unknown> = {};
  const n = Math.floor(rand() * 7);
  for (let j = 0; j < n; j++) {
    const k = pick(KEYS);
    o[k] = pick(VALUES[k]!);
  }
  // Escalations most of the time, so the esc-only fields get through to the payload.
  if (rand() < 0.5) o.esc = true;
  if (rand() < 0.3) delete o.ev;
  await sendCase(pick(["dev", "ana", "x".repeat(65)]), rand() < 0.97 ? "hi" : pick(BODIES), o);
}
// Each option alone, with and without esc and a reply target.
for (const k of KEYS)
  for (const v of VALUES[k]!)
    for (const extra of [{}, { esc: true }, { esc: true, re: [4] }, { esc: true, holds: [2], re: [4] }, { esc: true, choices: ["Yes", "No"], holds: [2] }])
      await sendCase("dev", "hi", { ...extra, [k]: v });
for (const b of BODIES) await sendCase("dev", b, {});

// ---- malformationOf / wellFormed ----

const base = { v: P.PROTOCOL_VERSION, id: "m1", from: "dev", body: "hi", kind: "msg", ts: TS };
const event = (ev: unknown) => ({ ...base, body: "", kind: "event", ev });
const payloads: unknown[] = [null, "text", 5, [], base, event({ op: "hello" }), { ...base, v: 0 }, { ...base, ts: "soon" }, { ...base, id: 5 }, { ...base, body: null }];

// Broken copies of recorded payloads: each string, number and value at depth 3 or less
// replaced. A mutation is kept as {at: [case, message], path, to} or {.., long: n}.
type Mut = { at: [number, number]; path: (string | number)[]; to?: unknown; long?: number };
const muts: Mut[] = [];
const perKey = new Map<string, number>();
const LONGS = [65, 101, 121, 201, 301, 501, 513, 2001, 4001, 10_001, 20_001];
const TOS: unknown[] = [5, "", " ", "a\nb", null, true, [], {}];
function walk(ci: number, mi: number, x: unknown, path: (string | number)[], op: string) {
  if (path.length > 3) return;
  if (path.length > 0) {
    const key = `${op} ${path.filter((p) => typeof p === "string").join(".")} ${typeof x}`;
    const n = perKey.get(key) ?? 0;
    if (n < 3) {
      perKey.set(key, n + 1);
      for (const to of TOS) muts.push({ at: [ci, mi], path, to });
      if (typeof x === "string") for (const long of LONGS) muts.push({ at: [ci, mi], path, long });
    }
  }
  if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) walk(ci, mi, v, [...path, Array.isArray(x) ? Number(k) : k], op);
}
cases.forEach((c, ci) =>
  c.messages.forEach((m, mi) => {
    const op = (m as { ev?: { op?: unknown } }).ev?.op;
    walk(ci, mi, m, [], typeof op === "string" ? op : (m as { kind?: string }).kind ?? "?");
  }),
);
const mutate = (m: Mut): unknown => {
  const p = structuredClone(cases[m.at[0]]!.messages[m.at[1]]) as unknown as Record<string | number, unknown>;
  let x = p;
  for (const k of m.path.slice(0, -1)) x = x[k] as Record<string | number, unknown>;
  x[m.path.at(-1)!] = m.long !== undefined ? "x".repeat(m.long) : structuredClone(m.to);
  return p;
};
const why = (p: unknown) => ({ why: malformationOf(p), ok: wellFormed(p) });
const malformed = payloads.map((p) => ({ p, ...why(p) }));
// Recorded messages as they arrived, in fold.json.gz order.
const arrived = cases.map((c) => c.messages.map((m) => why(m)));
const mutated = muts.map((m) => ({ ...m, ...why(mutate(m)) }));

// ---- small rules ----

const afters = [
  [0, 0],
  [3, TS],
  [-1, 0],
  [0, -1],
  [2 ** 53 - 1, 2 ** 53 - 1],
  [2 ** 53, 0],
  [0, 2 ** 53],
  [-(2 ** 53), 0],
].map(([head, at]) => ({ head, at, ok: S.wellFormedAfter({ head: head!, at: at! }) }));
const sendIds = ["", "a".repeat(15), "a".repeat(16), "a".repeat(64), "a".repeat(65), "abc-DEF_123-xyz-0", "has space in itxx", "ünïcödé-ünïcödé-x", "abcdefghijklmnop\n", "😀".repeat(8), "😀".repeat(16)].map((s) => ({
  s,
  ok: P.wellFormedSendId(s),
}));
const decisions = [
  ["A: Done — purged", "B: Not yet — no access"],
  ["Done", "Not yet"],
  ["A: keep clearing", "B: rebuild dedup"],
  ["Done"],
  ["done", "not yet"],
  ["DONE.", "NOT YET"],
  ["a) Done", "b - Not yet"],
  ["Done!", "Not yet"],
  ["Doneish", "Not yet"],
  ["Done ", " not yet   "],
  ["AB: Done", "Not yet"],
  ["1: Done", "Not yet"],
  ["Done\tnow", "Not yet\nreally"],
  ["Done", "Not yet", "Maybe"],
  [],
].map((choices) => ({ choices, needs: S.decisionNeedsStep(choices) }));

// ---- mayI and confirm ----

function folded(c: Case): ChannelState | null {
  if (!c.state) return null;
  try {
    return fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    return null;
  }
}
const session = (me: string, state: ChannelState, dropped = false) => {
  const s = Object.create(SessionMessaging.prototype) as Record<string, unknown>;
  // `me` and the rest are getters on the session; the instance shadows them.
  const own = (k: string, value: unknown) => Object.defineProperty(s, k, { value });
  own("me", me);
  own("state", () => Effect.succeed({ state, messages: [] }));
  own("ch", { dropped: () => dropped });
  return s as unknown as {
    mayI(m: { kind: string; ev?: unknown; to?: string[] }): Effect.Effect<void, unknown>;
    confirm(seq: number): Effect.Effect<unknown, unknown>;
  };
};
const refused = async (e: Effect.Effect<unknown, unknown>): Promise<string | null> => {
  const exit = (await Effect.runPromiseExit(e as never)) as unknown as { _tag: string; cause?: { reasons: { error?: { _tag?: string; message?: string } }[] } };
  if (exit._tag === "Success") return null;
  const err = exit.cause?.reasons[0]?.error;
  if (err?._tag !== "Rejected" || typeof err.message !== "string") throw new Error(`not a refusal: ${JSON.stringify(exit)}`);
  return err.message;
};
const ASKS: { kind: string; ev?: unknown; to?: string[] }[] = [
  { kind: "msg" },
  { kind: "msg", to: [] },
  { kind: "ask", to: ["*"] },
  { kind: "blocking" },
  { kind: "status" },
  { kind: "nope" },
  { kind: "event", ev: { op: "hello" } },
  { kind: "event", ev: { op: "release" } },
  { kind: "event", ev: { op: "task.add", title: "t" } },
  { kind: "event", ev: { op: "ask.close" } },
  { kind: "event", ev: { op: "fact.set" } },
  { kind: "event", ev: { op: "react" } },
  { kind: "event" },
];
const mays: { case: number; patch: string; me: string; asks: (string | null)[] }[] = [];
const patches: Record<string, (s: ChannelState) => void> = {
  none: () => {},
  hold: (s) => void (s.hold = { by: "jon", at: 1, seq: 1 } as never),
  "hold with note": (s) => void (s.hold = { by: "jon", at: 1, seq: 1, note: "release day" } as never),
  "read-only": (s) => {
    for (const m of s.members.values()) (m as { scopes: string[] }).scopes = [];
  },
  limited: (s) => {
    for (const m of s.members.values()) (m as { scopes: string[] }).scopes = ["post", "facts"];
  },
  "limited, hold": (s) => {
    for (const m of s.members.values()) (m as { scopes: string[] }).scopes = ["ask", "tasks"];
    s.hold = { by: "jon", at: 1, seq: 1 } as never;
  },
};
let looked = 0;
for (const [ci, c] of cases.entries()) {
  if (ci % 9 !== 0) continue;
  const state0 = folded(c);
  if (!state0 || state0.members.size === 0) continue;
  for (const [patch, f] of Object.entries(patches)) {
    const state = structuredClone(state0);
    f(state);
    const names = [...state.members.keys()];
    const people = names.filter((n) => {
      const m = state.members.get(n)!;
      return m.kind === "human" || !!m.owner;
    });
    for (const me of [...names.slice(0, 4), "stranger"]) {
      const asks = [...ASKS, { kind: "msg", to: people.slice(0, 2) }, { kind: "msg", to: [...people.slice(0, 1), ...names.slice(0, 2)] }];
      mays.push({ case: ci, patch, me, asks: await Promise.all(asks.map((a) => refused(session(me, state).mayI(a)))) });
    }
  }
  if (++looked >= 80) break;
}
const firstState = folded(cases.find((c) => c.state)!)!;
const notAccepted = await Promise.all([1, 7, 12_345].map(async (seq) => ({ seq, text: await refused(session("dev", firstState, true).confirm(seq)) })));

const out = { sends, recorded, skipped, malformed, arrived, mutated, afters, sendIds, decisions, mays, mayAsks: ASKS, notAccepted };
const json = JSON.stringify(out);
await Bun.write(new URL("send_l.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(json), { level: 9 }));
console.log(
  `send_l: ${sends.length} made-up sends, ${recorded.length} from recorded messages (${skipped} skipped as untyped), ${malformed.length} payloads, ${mutated.length} mutations, ${mays.length} mayI seats, ${json.length} bytes`,
);
