// Writes text_e.json: what the TypeScript text modules answer (routing, roles, reentry,
// spec lines, format helpers, describeEvent and the headless brief and nudge) over a spread of
// the channel states recorded in fold.json.gz, for several members and times.
// tests/text_e_vectors.rs reads each case's state from fold.json.gz and must answer the same.
// Run from the repo root: bun rust/kiwi-core/vectors/text_e.ts
import { fold } from "../../../packages/core/src/state/fold.ts";
import { areasOf, pickFor, taskAreas, taskCandidates } from "../../../packages/core/src/routing.ts";
import { formatCandidates } from "../../../packages/core/src/routing-text.ts";
import {
  areasOfRoles,
  balanced,
  briefsOfRoles,
  prefFor,
  readAreas,
  readBrief,
  readRolePref,
  readRoute,
  roleForAreas,
  roleModels,
  rolePrefText,
  rolesOf,
  routeText,
} from "../../../packages/core/src/roles.ts";
import { leadCheckpointRefusal, REENTRY_MAX, reentryText } from "../../../packages/core/src/reentry.ts";
import { commentsLine, formatSpec, formatSpecs, planningText, specLine } from "../../../packages/core/src/spec-lines.ts";
import { ago, cardLine, cleanBody, describeEvent, formatStatus, left, markedText, proofLabel, taskStateWord, tokensWord } from "../../../packages/core/src/format.ts";
import { briefText, nudge, roleBrief, rolesLine, scheduledRun, RESTARTED } from "../../../src/headless/brief.ts";
import { nextWork, workName } from "../../../src/loop/work.ts";
import { briefText as agentBrief } from "../../../src/brief.ts";
import type { ChannelState } from "../../../packages/core/src/state.ts";

type Case = { test: string; messages: { seq: number; ts?: number; body?: string; ev?: unknown }[]; roster: never; now: number; roomsFloor: never; guardFloor: never };

const dir = new URL("./", import.meta.url);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

const HOUR = 3_600_000;
const undef = <T>(x: T | undefined): T | null => (x === undefined ? null : x);

// Cases from the tests that exercise these modules, then every 20th other case.
const FOCUS = /routing|task-who|task-areas|task-needs|spec|lead-board|checkpoint|lead-duty|hooks|task-snapshot|reply-spec|roles|schedule|compact|review|landing|steps|github|newer-ops|card/;
const picked: number[] = [];
const perTest = new Map<string, number>();
cases.forEach((c, i) => {
  const n = perTest.get(c.test) ?? 0;
  if ((FOCUS.test(c.test) && n < 3) || i % 20 === 0) {
    picked.push(i);
    perTest.set(c.test, n + 1);
  }
});

const out: unknown[] = [];
for (const i of picked) {
  const c = cases[i]!;
  let state: ChannelState;
  try {
    state = fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    continue;
  }
  const base = Math.max(0, ...c.messages.map((m) => m.ts ?? 0), ...[...state.tasks.values()].map((t) => t.updatedAt));
  const nows = [base + 30_000, base + 2 * HOUR + 17_000, base + 3 * 24 * HOUR + 5];
  const names = [...state.members.keys()];
  const members = [...new Set([...(state.lead ? [state.lead] : []), ...names.slice(0, 4), "nobody"])];
  const agent = [...state.members.values()].find((m) => m.kind === "agent" && m.name !== state.lead)?.name;
  const open = [...state.tasks.values()].filter((t) => t.state !== "done").slice(0, 6);

  const tasks = open.map((t) => {
    const cs = taskCandidates(state, t.id);
    return {
      id: t.id,
      candidates: cs,
      pick: pickFor(cs)?.name ?? null,
      text: formatCandidates(t, cs, state),
      bare: t.needs?.length ? formatCandidates(t, cs) : null,
      areas: taskAreas(state, t),
    };
  });

  const who = members.map((me, k) => {
    const now = nows[k % nows.length]!;
    const n1 = nudge({ state, forMe: 0 }, me, null, "kiwi", now);
    const n2 = nudge({ state, forMe: 2, latest: 7 }, me, null, "mc", now);
    const n3 = nudge({ state, forMe: 1 }, me, n1.key, "kiwi", now);
    return {
      me,
      now,
      reentry: reentryText(state, me, now, REENTRY_MAX, "kiwi"),
      short: [400, 120, 60].map((max) => reentryText(state, me, now, max, "mc")),
      work: ((w) => (w ? workName(w) : null))(nextWork(state, me, 0)),
      nudges: [n1, n2, n3],
    };
  });

  const lead = state.lead ?? names[0] ?? "nobody";
  const allNamed = `${[...state.tasks.keys()].map((id) => `T${id}`).join(" ")} ${state.openAsks.map((m) => `#${m.seq}`).join(" ")}`;
  const refusals = ["", "  ", "T1 #2", allNamed, `x${allNamed}`, "T1a #3b T2_ (T3) #4."].map((text) => leadCheckpointRefusal(state, lead, text));

  const short = (n: string) => n.length % 2 === 1;
  const specs = [...state.specs.values()].slice(0, 4).map((s) => ({
    ask: s.ask,
    line: [specLine(state, s), specLine(state, s, short)],
    full: formatSpec(state, s, short, lead),
    planning: [planningText(state, s, "mc"), planningText(state, s, "mc", true)],
  }));

  const msgs = c.messages.slice(-40);
  const events = msgs.map((m) => ({
    seq: m.seq,
    with: undef(describeEvent(m as never, state)),
    without: undef(describeEvent(m as never)),
  }));

  out.push({
    case: i,
    test: c.test,
    tasks,
    who,
    refusals,
    lead,
    briefs: [briefText(state, lead, "alias", null, nows[0]!, "kiwi"), ...(agent ? [briefText(state, agent, "proj", "First.", nows[1]!, "mc", "coder")] : [])],
    agent: agent ?? null,
    rolesLine: rolesLine(state),
    roleBriefs: ["coder", "security", "docs"].map((r) => roleBrief(state, r)),
    specs,
    formatSpecs: [formatSpecs(state), formatSpecs(state, true, short)],
    words: [...state.tasks.values()].slice(0, 20).map((t) => taskStateWord(t)),
    cards: [...state.members.values()].map((m) => [cardLine(m.card), cardLine(m.card, m.runs, false)]),
    events,
  });
}

// ---- describeEvent over every kind of event the recorded logs hold ----
// Up to two messages per op and set of fields, each with its case's folded state.
const seenShape = new Map<string, number>();
const events: unknown[] = [];
cases.forEach((c, i) => {
  let state: ChannelState | undefined;
  c.messages.forEach((m, k) => {
    const ev = m.ev as Record<string, unknown> | undefined;
    const shape = ev
      ? `${String(ev.op)}|${Object.keys(ev).sort().join(",")}|${Object.entries(ev)
          .filter(([, v]) => !v)
          .map(([k]) => k)
          .sort()
          .join(",")}`
      : "-";
    const n = seenShape.get(shape) ?? 0;
    if (n >= 2) return;
    seenShape.set(shape, n + 1);
    try {
      state ??= fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
    } catch {
      return;
    }
    let said: string | null;
    try {
      said = undef(describeEvent(m as never, state));
    } catch {
      said = "(throws)";
    }
    events.push({
      case: i,
      at: k,
      with: said,
      without: (() => {
        try {
          return undef(describeEvent(m as never));
        } catch {
          return "(throws)";
        }
      })(),
    });
  });
});

// ---- recorded states with schedules, roles and a heavy board patched in ----
// A patch sets the lead, sets facts (a Map.set: replaced in place, new ones last) and
// merges fields into tasks; tests/text_e_vectors.rs applies the same patch to the JSON state.
type Patch = { lead?: string; facts?: [string, Record<string, unknown>][]; tasks?: [number, Record<string, unknown>][] };
function patched(i: number, patch: Patch): ChannelState {
  const c = cases[i]!;
  const state = fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor) as ChannelState & { lead: string | null };
  if (patch.lead !== undefined) state.lead = patch.lead;
  for (const [k, f] of patch.facts ?? []) state.facts.set(k, f as never);
  for (const [id, part] of patch.tasks ?? []) state.tasks.set(id, { ...state.tasks.get(id)!, ...part } as never);
  return state;
}
const kinds = (c: Case) => {
  const s = fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  const ms = [...s.members.values()];
  return { human: ms.find((m) => m.kind === "human")?.name, agents: ms.filter((m) => m.kind === "agent" && !m.owner).map((m) => m.name), tasks: [...s.tasks.keys()] };
};
const SP = "America/Sao_Paulo";
const SET = Date.parse("2026-12-01T00:00:00Z");
const scenarios: unknown[] = [];
let made = 0;
const usedTests = new Set<string>();
const BOARD_STATES = ["todo", "doing", "review", "landing", "done"];
const boardSizes = [1, 13, 40, 150];
const boardRooms = [9000, 4000, 1500, 400, 150];
function crowded(state: ChannelState, size: number, owner: string): ChannelState {
  const [first] = [...state.tasks.values()];
  const tasks = new Map(state.tasks);
  for (let n = 0; n < size; n++) {
    const id = 20_000 + n;
    tasks.set(id, { ...first!, id, title: `Item ${n} é${"t".repeat(n)}`, owner: n % 7 === 6 ? null : owner, state: BOARD_STATES[n % 5], notes: [] } as never);
  }
  const openAsks = Array.from({ length: size }, (_, n) => ({ v: 1, id: `q${n}`, from: owner, to: ["worker-z"], ts: SET, seq: 30_000 + n, rts: SET, kind: "ask", body: `Question ${n}?`, sigOk: true }));
  return { ...state, tasks, openAsks: [...state.openAsks, ...openAsks] } as never;
}
for (let i = 0; i < cases.length && made < 3; i++) {
  let k: ReturnType<typeof kinds>;
  try {
    k = kinds(cases[i]!);
  } catch {
    continue;
  }
  if (!k.human || k.agents.length < 2 || k.tasks.length < 12 - made * 4 || usedTests.has(cases[i]!.test)) continue;
  usedTests.add(cases[i]!.test);
  made++;
  const [lead, other] = k.agents as [string, string];
  const fact = (key: string, value: string, by: string, seq: number) => [key, { key, value, by, ts: SET, seq }] as [string, Record<string, unknown>];
  const facts = [
    fact("schedule.triage", `weekdays 09:00 tz=${SP} | Triage new GitHub issues`, k.human, 9001),
    fact("schedule.sneaky", `daily 09:00 tz=${SP} | sneaky`, other, 9002),
    fact("schedule.paused", `daily 09:00 tz=${SP} off | never`, k.human, 9003),
    ...(made === 3 ? [fact("schedule.hourly", "hourly :15 tz=UTC | Check the queue", lead, 9004)] : []),
    ...(made === 2 ? [fact("schedule-ran.triage", "2026-12-14T09:00", lead, 9005)] : []),
    fact("role.default", "claude", k.human, 9006),
    fact("role.security", "codex gpt-6 high max=1 | claude opus p=2", k.human, 9007),
    fact("route.security", `@${other} sumi`, k.human, 9008),
    fact("brief.security", "  someone who checks auth\n and payments ", k.human, 9009),
    fact("areas.security", "src/auth src/payments", k.human, 9010),
    fact("brief.coder", "writes the code", k.human, 9011),
    fact(`lead checkpoint/${lead}`, `Where it stands:\n${"x".repeat(1600)}\nT1 next`, lead, 9012),
  ];
  const long = `Branch t7, last commit abc.\n${"done: a thing; ".repeat(130)}\u001b[2J traps\nnext: more`;
  const tasks = k.tasks
    .slice(0, 11)
    .map(
      (id, n) =>
        [
          id,
          {
            owner: n % 4 === 3 ? other : lead,
            state: n % 3 === 0 ? "doing" : "todo",
            notes: [{ seq: 9100 + n, by: lead, ts: SET + n * 60_000, text: n % 2 ? long : "short\nnote", ...(n % 2 ? { checkpoint: true } : {}) }],
          },
        ] as [number, Record<string, unknown>],
    );
  const patch: Patch = { lead, facts, tasks };
  const state = patched(i, patch);
  const nows = ["2026-12-14T12:05:00Z", "2026-12-14T19:00:00Z", "2026-12-14T11:20:00Z", "2026-12-13T12:05:00Z"].map(Date.parse);
  scenarios.push({
    case: i,
    patch,
    nows,
    lead,
    other,
    nudges: nows.flatMap((now) => {
      const a = nudge({ state, forMe: 0 }, lead, null, "kiwi", now);
      return [a, nudge({ state, forMe: 0 }, lead, a.key, "kiwi", now), nudge({ state, forMe: 3, latest: 4 }, other, null, "kiwi", now)];
    }),
    briefs: [briefText(state, lead, "c", "Go.", nows[0]!, "kiwi"), briefText(state, other, "c", null, nows[0]!, "mc", "security")],
    reentry: [lead, other].flatMap((me) => [4000, 2500, 900, 300, 100, 30].map((max) => reentryText(state, me, nows[0]!, max, "kiwi"))),
    asked: formatStatus({ alias: "c", check: "x", me: lead, state: crowded(state, 40, other), online: new Map(), unread: 0, now: nows[0]! }),
    boards: boardSizes.flatMap((size) => boardRooms.map((max) => reentryText(crowded(state, size, other), lead, nows[0]!, max, "kiwi"))),
  });
}

// ---- inputs that need no state ----
const spans = [
  -5000,
  0,
  1,
  499,
  500,
  1499,
  1500,
  29_499,
  29_500,
  59_499,
  59_500,
  89_999,
  90_000,
  3_569_999,
  3_570_000,
  3_599_999,
  5_399_999,
  5_400_000,
  47 * HOUR,
  47.5 * HOUR,
  48 * HOUR,
  60 * HOUR - 1,
  60 * HOUR,
  1e10,
];
for (let s = 7; s < 1e9; s = Math.floor(s * 1.37) + 11) spans.push(s);
const roleTexts = [
  "",
  "claude",
  "codex gpt-6 high",
  "claude - max",
  "claude opus high needs=gpu | codex gpt-6 p=2 | claude sonnet p=2",
  "claude opus max=2 | codex gpt-6 p=2 max=4",
  "claude p=0x2",
  "claude p=1e1",
  "claude p=+3",
  "claude p=1.0 max=.5",
  "claude max=99 p=99",
  "claude max=100",
  "claude p=",
  "claude needs=gpu needs=x",
  "claude needs=GPU,,Docker  ",
  "  pi  m  e  ",
  "claude a/b:c@d+e-f.g",
  "claude _bad",
  "claude |",
  "| claude",
  "codex - -",
  "codex x y z",
  "mcode -",
  "claude p=1",
  "kimi k2 needs=",
];
const routes = ["sumi flint", " @sumi,flint , sumi  @flint ", "", "sumi $(rm) -x", "@@x a.b_c-d ,,, Z9", "-x _y .z", "a".repeat(64) + " " + "b".repeat(65)];
const areaTexts = ["./src/relay/, ios  ../x src/relay", "a/../b, ./c//, /d, e/.., .., x/y/z", "src/a@b+c", ",,", "./", "a".repeat(121)];
const briefs = ["  someone who checks auth\n and payments for security holes ", "", "x".repeat(700), "a b c"];
const fileSets = [
  ["src/relay/github.ts", "src/relay/route.ts", "web/src/components/conversation/index.tsx", "README.md", "test/x.test.ts"],
  ["a/b/c/d/e.ts", "a/b/c/f.ts", "A/x", "a/x", "_a/x", "-a/x", "a.b/x", "a/b/x", "a/b/x", "./a/x", "a//b"],
  Array.from({ length: 30 }, (_, k) => `d${k % 25}/f${k}.ts`),
];
const roleFacts = new Map([
  ["role.default", { value: "claude" }],
  ["role.security", { value: "codex gpt-6 high max=1 | claude opus p=2" }],
  ["route.security", { value: "sumi" }],
  ["route.Odd", { value: "@x" }],
  ["brief.security", { value: "  checks auth " }],
  ["areas.security", { value: "src/auth src/payments" }],
  ["areas.mobile", { value: "ios android" }],
  ["areas.relay-perf", { value: "src/relay/worker" }],
  ["brief.docs", { value: "keeps the docs in step" }],
  ["role.Bad", { value: "claude" }],
]);
const touchedSets = [["ios/engine"], ["src/relay/worker"], ["src/relay"], ["src/auth/keys"], ["ui/src"], ["src", "ios"], []];
const urls = [
  "https://github.com/a/b/pull/1",
  "https://GitHub.com:443/x",
  "http://user:pw@Example.ORG/x?y#z",
  "not a url",
  "mailto:a@b",
  "ftp://h/x",
  "https://",
  "file:///tmp/x",
  "foo://Host/x",
  "https://[::1]:80/x",
  "x:",
];
const bodies = ["plain", "a\nb", "a\r\nb\rc", "esc\u001b[2Jx", "rtl‮abc​z", "\u0085next line", "tab\tkept\u000bgone"];

const persona = { name: "Scout", role: "explorer", capabilities: ["write", "tasks"], areas: ["src/a", " b\u2028c\u202e "], instructions: "Look\r\naround \u202e\n  ok  \r" };
const base = { alias: "c", agent: "mac", mc: "kiwi", listen: "" };
const full = { alias: "proj", agent: "win", mc: "kiwi --as win", listen: "Messages reach you by hooks.", human: "jon", hold: "ON HOLD", charter: "Goal: x", lead: "The lead is ana." };
const agentBriefs = [
  base,
  { ...full, scopes: ["post", "ask", "tasks", "facts"], contextLine: true, memberRooms: ["ops"] },
  { ...full, scopes: [] },
  { ...full, scopes: ["post", "facts"], memberRooms: ["a", "b"] },
  { ...base, persona, scopes: ["post"] },
  { ...base, persona: { ...persona, name: "Explorer", askPeople: false, capabilities: [], areas: [], instructions: "" } },
  { ...base, persona: { name: "Lead", role: "lead", capabilities: ["write", "assign"], areas: [], instructions: "x" } },
  { ...base, persona: { name: "Rev", role: "reviewer", capabilities: ["write", "review"], askPeople: true, areas: [], instructions: "" } },
].map((b) => [b, agentBrief(b as never)]);

const global = {
  agentBriefs,
  ago: spans.map((s) => [s, ago(1_000_000_000_000, 1_000_000_000_000 + s)]),
  left: spans.map((s) => [s, left(1_000_000_000_000 + s, 1_000_000_000_000)]),
  tokens: [0, 1, 499, 500, 999, 1499, 1500, 999_499, 999_500, 1_000_000, 1_049_999, 1_050_000, 12_345_678].map((n) => [n, tokensWord(n)]),
  roles: roleTexts.map((t) => {
    const pref = readRolePref(t);
    return {
      text: t,
      pref,
      back: pref ? rolePrefText(pref) : null,
      models: pref ? roleModels(pref) : null,
      first: pref
        ? (balanced(
            roleModels(pref),
            () => true,
            () => 0,
          )?.harness ?? null)
        : null,
    };
  }),
  routes: routes.map((r) => [r, readRoute(r), routeText(r.split(" "))]),
  areas: areaTexts.map((a) => [a, readAreas(a)]),
  briefs: briefs.map((b) => [b, readBrief(b)]),
  areasOf: fileSets.map((f) => [f, areasOf(f)]),
  rolesOf: [...rolesOf(roleFacts)],
  prefFor: ["security", "nope", undefined].map((r) => prefFor(rolesOf(roleFacts), r)?.harness ?? null),
  briefsOfRoles: [...briefsOfRoles(roleFacts)],
  areasOfRoles: [...areasOfRoles(roleFacts)],
  roleForAreas: touchedSets.map((t) => [t, roleForAreas(areasOfRoles(roleFacts), t)]),
  rolesLine: rolesLine({ facts: roleFacts } as never, "mc"),
  roleBriefs: ["security", "docs", "coder", "mobile"].map((r) => roleBrief({ facts: roleFacts } as never, r)),
  proofs: urls.map((u) => [u, proofLabel({ url: u })]),
  bodies: bodies.map((b) => [b, cleanBody(b), markedText(b)]),
  comments: [[5], [1, 2], [1, 2, 3, 4, 5, 6, 7]].map((s) => commentsLine(9, s, "mc")),
  scheduled: ["sched:triage@2026-12-14T09:00", "sched:x", "sched:@y", "coding:T7", "sched:a@b@c"].map((k) => scheduledRun(k)),
  restarted: [RESTARTED(true), RESTARTED(false, "mc")],
};

// Long strings repeat across cases (briefs, nudges): each is kept once in `strings` and
// written in its place as {"s": index}.
const strings: string[] = [];
const index = new Map<string, number>();
const intern = (v: unknown): unknown => {
  if (typeof v === "string" && v.length > 120) {
    let k = index.get(v);
    if (k === undefined) {
      k = strings.length;
      strings.push(v);
      index.set(v, k);
    }
    return { s: k };
  }
  if (Array.isArray(v)) return v.map(intern);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, intern(x)]));
  return v;
};
const json = JSON.stringify({ strings: null, ...(intern({ global, events, scenarios, cases: out }) as object) }).replace('"strings":null', `"strings":${JSON.stringify(strings)}`);
await Bun.write(new URL("text_e.json", dir), json);
console.log(`${out.length} cases, ${json.length} bytes`);
