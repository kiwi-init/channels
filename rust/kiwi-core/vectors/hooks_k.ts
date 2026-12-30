// Writes hooks_k.json.gz: what the TypeScript hook answers say and how they size it
// (src/hooks/answer.ts, context-line.ts, checkpoint-ask.ts, persona-line.ts, reach.ts,
// docWakeLine in src/agent/docs.ts, and packages/core/src/wake.ts).
//
// Over every channel state recorded in fold.json.gz, for a few seats each: the seat's open
// tasks and context nudges, what it owes a checkpoint request, its personality mark and
// change line, and the real `unreadText` (with a stand-in session and doc wakes queued in a
// scratch KIWI_HOME) over its recorded messages at several budgets. Then made-up inputs for
// the budget math (tiny and huge budgets, hundreds of unread lines, unicode), the hook
// envelopes, Grok's background tasks, every harness's reach text and wake path.
//
// tests/hooks_k_vectors.rs reads each case's messages and state from fold.json.gz and must
// answer the same.
//
// Run from the repo root with a clean environment, so the hooks read no real install:
//   d=$(mktemp -d) && env -i PATH="$PATH" HOME="$d" KIWI_HOME="$d" bun rust/kiwi-core/vectors/hooks_k.ts
// Everything comes through @kiwi/core, as src/hooks imports it, so one copy of each module
// loads.
import * as Effect from "effect/Effect";
import { fold } from "@kiwi/core/state/fold.ts";
import { tokensWord } from "@kiwi/core/format.ts";
import { CONTEXT_LINE, type Message } from "@kiwi/core/protocol.ts";
import type { ChannelState } from "@kiwi/core/state.ts";
import type { Persona } from "@kiwi/core/personality.ts";
import { owedBy } from "@kiwi/core/state/checkpoint-asks.ts";
import { asOption, channelOption, isWakeVia, listenedPath, pulledPath, pullsWake, readWakeSeat, viaOf, wakeArgv, wakeKey, wakePath, wakePrompt, wakesInSession, wakeWords, type WakeHarness, type WakePath } from "@kiwi/core/wake.ts";
import {
  backgroundTasks,
  CLIP_MIN,
  cursorFollow,
  cursorStopFollowup,
  fitReminder,
  fitting,
  freshAt,
  grokMonitorListens,
  grokShellListens,
  handOver,
  hookOutput,
  kimiReason,
  noticeKind,
  printed,
  seatBudget,
  startBudgets,
  startContext,
  stopReason,
  stopStyle,
  stopUnreadMax,
  unreadText,
  withHanded,
  type HookInput,
  type Reminder,
  type Unread,
} from "../../../src/hooks/answer.ts";
import { crossing, nudgeShort, nudgeText, openTasksOf } from "../../../src/hooks/context-line.ts";
import { owedMark, owedText } from "../../../src/hooks/checkpoint-ask.ts";
import { LISTENER_ASKS, lastReminder, nextListenerAsk } from "../../../src/hooks/listener-asks.ts";
import { personaChange, personaMark } from "../../../src/hooks/persona-line.ts";
import { GROK_LISTENER_ENDS, GROK_SHOWS, howMessagesReachYou, runInBackground, startListener, wakeYourself, wokenBy } from "../../../src/hooks/reach.ts";
import { docWakeLine } from "../../../src/agent/docs.ts";
import { addDocWake, pendingDocWakes, type DocWakeItem } from "../../../src/config/doc-wakes.ts";
import { COMMANDS } from "../../../src/brief.ts";
import { inHeadless, HEADLESS, SEAT_TOKEN } from "../../../src/hold.ts";
import { hooksListen } from "../../../src/hooks/install/claude.ts";
import { piInstalled } from "../../../src/hooks/install/pi.ts";
import { mimoInstalled } from "../../../src/hooks/install/mimo.ts";
import { shellQuote } from "../../../src/hooks/self.ts";

type Case = { test: string; messages: Message[]; roster: never; now: number; roomsFloor: never; guardFloor: never; state?: unknown };

const dir = new URL("./", import.meta.url);
const root = new URL("../../../", dir);
const cases = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await Bun.file(new URL("fold.json.gz", dir)).bytes()))) as Case[];

if (!process.env.KIWI_HOME || process.env.CLAUDECODE || process.env.TMUX_PANE) throw new Error("run with env -i and a scratch KIWI_HOME (see the header)");

const MIN = 60_000;
const undef = <T>(x: T | undefined | null): T | null => (x === undefined ? null : x);
// Rust strings can't hold half a surrogate pair: a JS slice that cuts one keeps the high
// half, the Rust port drops the character. Drop lone halves here so both say the same.
const wf = (s: string): string => s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");
const wfn = (s: string | null | undefined): string | null => (s == null ? null : wf(s));
// FNV-1a over UTF-16 units, for long texts: the Rust test hashes the same way.
const fnv = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
};
const LONG = 400;
const txt = (s: string | null): unknown => (s === null ? null : wf(s).length > LONG ? { len: wf(s).length, h: fnv(wf(s)) } : wf(s));

// ---- the parts answer.ts keeps private or inline: taken from its source, so they can't drift ----
const answerSrc = await Bun.file(new URL("src/hooks/answer.ts", root)).text();
const must = (snippet: string) => {
  if (!answerSrc.includes(snippet)) throw new Error(`answer.ts no longer says: ${snippet}`);
};
const from = answerSrc.indexOf("const TAGGED");
const to = answerSrc.indexOf("const LOGGED_CHARS");
const grokJs = new Bun.Transpiler({ loader: "ts" }).transformSync(answerSrc.slice(from, to).replace(/export function grokMonitorListens[\s\S]*?\n}\n/, ""));
const grokMonitorJoins = new Function(`${grokJs}; return grokMonitorJoins;`)() as (tasks: readonly { type: string; text: string }[]) => boolean;
must("function unreadHead(alias: string): string {\n  return `Unread messages for you (${alias}):`;");
must("function promptHead(alias: string): string {\n  return `New Kiwi Channels messages for you (${alias}):`;");
const promptHead = (alias: string) => `New Kiwi Channels messages for you (${alias}):`;
must("const stopHead = `Before stopping: unread Kiwi Channels messages for you (${b.alias}). Handle them (answer with \\`${mc} reply N \"…\"\\`):`;");
const stopHead = (alias: string, mc: string) => `Before stopping: unread Kiwi Channels messages for you (${alias}). Handle them (answer with \`${mc} reply N "…"\`):`;
must("`Before stopping: unread lines for you in Kiwi Channels (${b.alias}) that aren't messages. Each says what to do next:`");
const stopLinesHead = (alias: string) => `Before stopping: unread lines for you in Kiwi Channels (${alias}) that aren't messages. Each says what to do next:`;
must('const subagent = who.harness === "kimi" ? " If you are a subagent, ignore this and end your turn." : "";');
must("full: `Before you end this turn: no Kiwi listener of yours is running for ${b.alias}, so nothing would wake you when a message for you arrives.${subagent}\\n${how}`,");
must("short: `Before you end this turn: no Kiwi listener of yours is running for ${b.alias}.${subagent} ${start}`,");
const rearm = (alias: string, mc: string, harness: WakeHarness | undefined): Reminder | null => {
  const how = wakeYourself(mc, harness);
  const start = startListener(mc, harness);
  if (!how || !start) return null;
  const subagent = harness === "kimi" ? " If you are a subagent, ignore this and end your turn." : "";
  return {
    full: `Before you end this turn: no Kiwi listener of yours is running for ${alias}, so nothing would wake you when a message for you arrives.${subagent}\n${how}`,
    short: `Before you end this turn: no Kiwi listener of yours is running for ${alias}.${subagent} ${start}`,
  };
};
must("const text = [nudgeText(context, tasks, mc, lead), nudgeShort(tasks, mc, lead)].find((t) => t !== null && t.length <= budget);");
must("const full = `${mcBin()} ${channelOption(b.alias)} ${asOption(b.as)}`;");
must("const commands = [COMMANDS.join(mc), COMMANDS.join(full), `${mc} listen`, `${full} listen`];");
must("if (!text || text.length > budget) return null;");

// ---- every recorded state, for a few seats ----
function folded(c: Case): ChannelState | null {
  if (!c.state) return null;
  try {
    return fold(structuredClone(c.messages) as never, c.roster, c.now, c.roomsFloor, c.guardFloor);
  } catch {
    return null;
  }
}
const oddRe = (m: Message): boolean => m.re !== undefined && !(Array.isArray(m.re) && m.re.every((n) => Number.isSafeInteger(n)));

function seats(state: ChannelState): string[] {
  const ms = [...state.members.values()];
  const agent = ms.find((m) => m.kind === "agent" && m.name !== state.lead)?.name;
  const human = ms.find((m) => m.kind === "human")?.name;
  return [...new Set([state.lead ?? ms[0]?.name ?? "nobody", agent ?? "nobody", human ?? "nobody"])].filter(Boolean);
}

const MCS = ["kiwi", "kiwi -c a-channel --as worker-7", `kiwi -c 'r ü 🙂' --as ${"h".repeat(40)}`];
const USED = [CONTEXT_LINE, 262_431, 999_600, 1_250_000];
const BUDGETS = [6_000, 2_000, 700, 120];

// Doc wakes, queued for real so unreadText reads them back: none, two, and thirty.
const docBlock = (k: number, n: number): DocWakeItem => ({
  key: ["main", "task:7", "room:side", "task:12"][n % 4]!,
  th: `th${k}`,
  block: `b${k}-${n}`,
  author: n % 3 ? "jow" : `j\u001bow ${"é".repeat(n)}`,
  text: n % 5 === 4 ? `  ${"word ".repeat(250)}🙂 end  ` : `@olivia look at #${n}`,
  context: n % 2 ? `rodrigo: ${"c".repeat(n * 30)}` : "   ",
  selection: n % 3 === 0 ? null : n % 3 === 1 ? "" : `  the relay ${"s".repeat(n * 15)} `,
  at: 1_000 + n,
  ...(n % 7 === 6 ? { clock: { task: 7 + n, mover: "olivia", since: 31 } } : {}),
});
const DOC_SETS = [0, 2, 30];
const docSets = DOC_SETS.map((n, k) => Array.from({ length: n }, (_, j) => docBlock(k, j)));
const docsFor = (k: number, me: string): DocWakeItem[] => {
  const alias = `docs${k}`;
  if (pendingDocWakes(alias, me).length === 0) for (let n = 0; n < DOC_SETS[k]!; n++) addDocWake(alias, me, docBlock(k, n));
  const docs = pendingDocWakes(alias, me);
  if (JSON.stringify(docs) !== JSON.stringify(docSets[k])) throw new Error(`doc wakes for ${me} read back differently`);
  return docs;
};

const realNow = Date.now;
const recorded: unknown[] = [];
let unreadCount = 0;
cases.forEach((c, i) => {
  const state = folded(c);
  if (!state) return;
  const now = Math.max(0, ...c.messages.map((m) => m.ts ?? 0)) + 5 * MIN;
  const mc = MCS[i % MCS.length]!;
  const out = seats(state).map((me, si) => {
    const open = openTasksOf(state, me);
    const lead = state.lead === me;
    const used = USED[(i + si) % USED.length]!;
    const tasks = open.length ? open : i % 4 === 0 ? Array.from({ length: (i % 13) + 1 }, (_, k) => k * 3 + 1) : [];
    const nudge = [wfn(nudgeText({ used }, tasks, mc, lead)), wfn(nudgeShort(tasks, mc, lead))];
    const owed = [now, now + 2 * 24 * 60 * MIN].map((at) => {
      const o = owedBy(state, me, at);
      return o ? { tasks: o.tasks, lead: o.lead, seq: o.ask.seq, mark: owedMark(o), text: wfn(owedText(o, mc)) } : null;
    });
    const p = state.members.get(me)?.persona;
    const mark = personaMark(p);
    const persona = {
      mark,
      change: [null, "none", mark, "x"].flatMap((told) => [2_000, 200, 40].map((max) => wfn(personaChange(told, p, mc, max)))),
    };
    // The real unreadText, its session a stand-in that hands over the recorded messages.
    const msgs = c.messages.filter((m) => !oddRe(m));
    const pick = si === 0 ? msgs : si === 1 ? msgs.slice(-3) : msgs.slice(-12);
    const k = (i + si) % DOC_SETS.length;
    const docs = docsFor(k, me);
    const session = { alias: `docs${k}`, me, unread: () => Effect.succeed({ messages: pick, state, commit: () => Effect.void }), linkedMessages: () => Effect.succeed(pick) } as never;
    const unread = BUDGETS.map((max) => {
      Date.now = () => now;
      try {
        const u = Effect.runSync(unreadText(session, mc, max));
        unreadCount++;
        return { max, text: txt(u.text), messages: u.messages };
      } catch {
        return null;
      } finally {
        Date.now = realNow;
      }
    });
    return { me, open, used, tasks, lead, nudge, owed, persona, picked: pick.length, docs: k, unread };
  });
  recorded.push({ case: i, now, mc, seats: out });
});

// ---- made-up personas ----
const personas: (Persona | undefined)[] = [
  undefined,
  { name: "Reviewer", role: "reviewer", capabilities: ["write", "review"], areas: [], instructions: "Use a sub agent for each review." },
  { name: "Reviewer", role: "reviewer", capabilities: ["write", "review"], areas: [], instructions: "Use a sub agent for each review.", askPeople: true },
  { name: "Reviewer", role: "reviewer", capabilities: ["write", "review"], areas: [], instructions: "Use a sub agent for each review.", askPeople: false },
  { name: "Ünï 🙂 \"q\" \\ </script>", role: "lead", capabilities: [], areas: ["web", "ios ✨"], instructions: `${"x".repeat(1_900)}\r\nmore line\u0007` },
  { name: "B", role: "builder", capabilities: ["write", "merge", "notes"], areas: ["a\nb"], instructions: "" },
];
const personaCases = personas.map((p) => ({
  p: p ?? null,
  mark: personaMark(p),
  change: [null, "none", personaMark(p), "junk"].map((told) => [0, 1, 20, 40, 80, 300, 2_000].map((max) => wfn(personaChange(told, p, "kiwi -c ü --as x", max)))),
}));

// ---- made-up owed requests ----
const asks = [
  { seq: 40, at: 1, by: "jon", asks: [], unreachable: [], occurrence: null },
  { seq: 41, at: 1, by: "jön 🙂", asks: [], unreachable: [], occurrence: "2026-11-16T18:00" },
  { seq: 42, at: 1, by: "x", asks: [], unreachable: [], occurrence: "" },
];
const owedCases = asks.flatMap((ask) =>
  [[], [3], [3, 5], Array.from({ length: 10 }, (_, k) => k + 1), Array.from({ length: 9 }, (_, k) => k + 100)].flatMap((tasks) =>
    [false, true].map((lead) => ({ ask, tasks, lead, mark: owedMark({ ask, tasks, lead } as never), text: owedText({ ask, tasks, lead } as never, "kiwi --as ana") })),
  ),
);

// ---- context line ----
const crossings = [undefined, 0, 120_000, CONTEXT_LINE - 1, CONTEXT_LINE, CONTEXT_LINE + 1, 1_000_000].flatMap((used) => [false, true].map((over) => ({ used: undef(used), over, out: crossing(used, over) })));
const nudges = USED.concat([0, 400, 1_000_000, 999_499]).flatMap((used) =>
  [[], [7], [7, 9], Array.from({ length: 12 }, (_, k) => k + 1)].flatMap((tasks) =>
    [false, true].flatMap((lead) =>
      MCS.map((mc) => ({
        used,
        tasks,
        lead,
        mc,
        text: wfn(nudgeText({ used }, tasks, mc, lead)),
        short: wfn(nudgeShort(tasks, mc, lead)),
        fit: [0, 100, 200, 300, 600].map((budget) => wfn([nudgeText({ used }, tasks, mc, lead), nudgeShort(tasks, mc, lead)].find((t) => t !== null && t.length <= budget) ?? null)),
      })),
    ),
  ),
);
if (tokensWord(CONTEXT_LINE) !== "250k") throw new Error("CONTEXT_LINE moved");

// ---- the answer's budget math ----
const ALIASES = ["proj", "platform-workflow", "c".repeat(50), "c".repeat(140), "ünï-🙂"];
const mcOf = (alias: string, n: number) => (n === 0 ? "kiwi" : `kiwi -c ${alias} --as ${"a".repeat(n)}`);
const HARNESSES: (WakeHarness | undefined)[] = [undefined, "claude", "codex", "gemini", "cursor", "grok", "opencode", "kimi", "mimo", "grok-bot", "pi", "zcode", "agy", "deepcode", "mcode"];
const BUDGET_SWEEP = [-5, 0, 1, 2, 3, 10, 40, 60, 100, 150, 186, 200, 300, 400, 600, 900, 1_200, 1_600, 2_000, 3_164, 4_000, 6_000, 9_498, 20_000];

const followups = ALIASES.flatMap((alias) =>
  [0, 20, 55, 145].flatMap((n) => {
    const mc = mcOf(alias, n);
    return [true, false].flatMap((unread) => [undefined, ...BUDGET_SWEEP].map((max) => ({ alias, mc, unread, max: undef(max), out: wfn(cursorStopFollowup(alias, mc, unread, max)) })));
  }),
);

const reminders = ALIASES.flatMap((alias) =>
  [0, 30].flatMap((n) => {
    const mc = mcOf(alias, n);
    return HARNESSES.map((harness) => {
      const r = rearm(alias, mc, harness);
      const head = stopHead(alias, mc);
      return {
        alias,
        mc,
        harness: undef(harness),
        r,
        fit: BUDGET_SWEEP.map((budget) => {
          const rem = fitReminder(r, budget);
          const max = stopUnreadMax(head, rem, budget);
          return {
            budget,
            rem: wfn(rem),
            max,
            reason: txt(stopReason(head, max > 0 ? "u".repeat(Math.min(max, 50)) : "", rem)),
            follow: [true, false].map((unread) => wfn(cursorFollow(alias, mc, unread, r, budget))),
          };
        }),
      };
    });
  }),
);
const stopMaxes = ["", "h", stopHead("proj", "kiwi")].flatMap((head) => [null, "", "r", "r".repeat(500)].flatMap((rem) => BUDGET_SWEEP.map((budget) => ({ head, rem, budget, max: stopUnreadMax(head, rem, budget) }))));
const reasons = ["", "head"].flatMap((head) => ["", "u", "u\nv"].flatMap((unread) => [null, "", "rem"].map((rem) => ({ head, unread, rem, out: stopReason(head, unread, rem) }))));

const LINES: string[][] = [
  [],
  ["aaa", "bbb", "ccc"],
  ["a".repeat(10), "b"],
  ["", "", "x"],
  ["🙂".repeat(30), "日本語".repeat(10), "é"],
  Array.from({ length: 300 }, (_, k) => `#${k} line ${"z".repeat(k % 40)}`),
];
const fittings = LINES.flatMap((lines) => [-30, -1, 0, 1, 3, 4, 7, 20, 59, 61, 100, 1_000, 6_000, 20_000].map((max) => ({ lines, max, out: { count: 0, text: "", ...fitting(lines, max) } }))).map((f) => ({ ...f, out: { count: f.out.count, text: wf(f.out.text) } }));

const item = (seq: number, head: string, body: string): Unread => ({ line: `${head}: ${body}`, seq, head: head.length + 2 });
const plain = (seq: number, body: string) => item(seq, `#${seq} jon → all`, body);
const wide = `#1000 jon → ${Array.from({ length: 50 }, (_, i) => `recipient-with-a-long-handle-${i}`).join(",")}`;
const UNREADS: Unread[][] = [
  [],
  [plain(1000, "a".repeat(5_880))],
  Array.from({ length: 6 }, (_, i) => plain(1000 + i, `backlog-${i} ${"m".repeat(1_400)}`)),
  [plain(1000, "b".repeat(9_000)), plain(1001, "next")],
  [item(1000, wide, `BODY-START ${"c".repeat(4_000)}`)],
  [item(1000, wide, "d".repeat(3_000)), ...[10, 300, 1_200, 2_500, 30, 4_000, 80, 700].map((n, i) => plain(1001 + i, String.fromCharCode(97 + i).repeat(n)))],
  Array.from({ length: 500 }, (_, i) => plain(2000 + i, `${"🙂ü".repeat(i % 17)} line ${i}`)),
  [plain(7, `${"🙂".repeat(2_000)}`), { line: "▸ doc wake", seq: 0, head: 12 }],
  [{ line: "x".repeat(3_000), seq: 0, head: 0 }],
];
const MCH = ["kiwi", "kiwi -c a-channel-alias-that-is-quite-long-on-purpose-to-stretch-the-notes --as a-handle-that-is-long-too"];
const handOvers = UNREADS.flatMap((unread, u) =>
  MCH.flatMap((mc) => {
    const maxes = [0, 1, 50, 120, 400, CLIP_MIN, 1_500, 2_000, 3_000, 4_000, 6_000, 9_000, 50_000];
    for (let m = 1; m <= 7_000; m += u === 5 ? 97 : 997) maxes.push(m);
    return maxes.map((max) => {
      const h = handOver(unread, max, mc);
      return { u, mc, max, count: h.count, text: txt(h.text) };
    });
  }),
);
const handeds = ["", "text"].flatMap((text) => [null, "", "note"].map((note) => ({ text, note, out: withHanded(text, note) })));

const seatBudgets = Array.from({ length: 62 }, (_, k) => k - 1).map((seats) => ({ seats, out: seatBudget(seats) }));
const starts = ["a", "a-channel-alias-that-is-quite-long-on-purpose-to-stretch-the-header", "ü🙂"].flatMap((alias) =>
  [seatBudget(1), seatBudget(2), seatBudget(3), seatBudget(6), seatBudget(40), 100].flatMap((budget) => {
    const out = [];
    for (let brief = -50; brief <= budget + 100; brief += 113) {
      const b = startBudgets(alias, budget, brief);
      const unreads = [0, 1, b.reentry, 3_000].map((used) => b.unread(used));
      const reentry = b.reentry ? "r".repeat(Math.min(b.reentry, 30)) : null;
      const unreadMax = b.unread(reentry?.length ?? 0);
      const text = startContext(alias, "x".repeat(Math.max(0, Math.min(brief, 40))), reentry, unreadMax > 0 ? "u".repeat(Math.min(unreadMax, 30)) : "");
      out.push({ alias, budget, brief, reentry: b.reentry, unreads, text });
    }
    return out;
  }),
);
const startTexts = [
  ["a", "", null, ""],
  ["a", "brief", "", "unread"],
  ["a", "brief", "re", ""],
  ["ü", "brief\nmore", "re\nentry", "u1\nu2"],
].map(([alias, brief, reentry, unread]) => ({ alias, brief, reentry, unread, out: startContext(alias!, brief!, reentry ?? null, unread!) }));
const heads = ALIASES.map((alias) => ({ alias, prompt: promptHead(alias), stop: stopHead(alias, mcOf(alias, 10)), lines: stopLinesHead(alias), mc: mcOf(alias, 10) }));

// ---- envelopes ----
const KINDS = ["cursor-start", "start", "gemini-prompt", "agy-inject", "prompt", "followup", "block", "deny", "agy-continue"] as const;
const TEXTS = ["a", "", "two\nlines \"quoted\" \\ back", "ctl \u0000\u0001\u001f\u007f    </script> 🙂 é", "x".repeat(50)];
const answerLists = [
  [],
  ...KINDS.map((kind) => [{ kind, text: "a" }]),
  ...KINDS.map((kind) => TEXTS.map((text) => ({ kind, text }))),
  ...KINDS.map((kind, k) => [{ kind, text: "first" }, { kind: KINDS[(k + 1) % KINDS.length]!, text: "other" }, { kind, text: TEXTS[3]! }]),
];
const envelopes = answerLists.map((answers) => ({ answers, out: hookOutput(answers), kimi: kimiReason(answers), printed: printed(answers).length }));

// ---- hook inputs ----
const INPUTS: HookInput[] = [
  {},
  { hook_event_name: "Stop" },
  { hook_event_name: "Stop", status: "completed", loop_count: 0 },
  { hook_event_name: "AfterAgent" },
  { hook_event_name: "BeforeAgent" },
  { hook_event_name: "sessionStart" },
  { status: "completed", loop_count: 0 },
  { status: "aborted" },
  { status: "" },
  { status: null as never },
  { loop_count: 3 },
  { loop_count: "3" as never },
  { composer_mode: "agent" },
  { composer_mode: null as never },
  { is_background_agent: false },
  { is_background_agent: "yes" as never },
  { reason: "end_turn" },
  { reason: "other" },
  { reason: null as never },
  { terminationReason: "NO_TOOL_CALL" },
  { terminationReason: "ERROR" },
  { source: "resume" },
  { source: "startup" },
  { status: 0 as never },
  { status: 1 as never },
  { hook_event_name: 5 as never, status: true as never },
];
const kinds = INPUTS.flatMap((input) =>
  HARNESSES.flatMap((harness) => ["stop", "session-start", "prompt", "listen"].map((event) => ({ input, harness: undef(harness), event, out: noticeKind(event, input, harness ? { harness } : {}) }))),
);
const styles = INPUTS.map((input) => ({ input, style: stopStyle(input), fresh: freshAt(input, 1_234) }));

const RAW_TASKS: unknown[] = [
  undefined,
  "x",
  null,
  {},
  [],
  [
    { id: "1", type: "shell", status: "running", command: "kiwi listen" },
    { id: "2", type: "monitor", status: "running", description: "tail -f build.log" },
    { id: "3", type: "subagent", status: "running", description: "review", agentType: "explore" },
    "junk",
    null,
    [1],
  ],
  [
    { id: "d", type: "monitor", display_command: "[monitor] kiwi -c ch --as g listen" },
    { id: "e", type: "monitor", displayCommand: "[monitor] kiwi listen", description: "kiwi messages" },
    { id: "f", type: 5, kind: "monitor", command: 7, description: "kiwi -c ch --as g join" },
  ],
  [
    { id: "a", kind: "monitor", command: "kiwi -c ch --as g listen", description: "kiwi messages" },
    { id: "b", kind: "shell", type: "monitor", command: "tail -f x" },
    { id: "c", command: "no kind" },
  ],
  [{ type: "monitor", command: "/opt/kiwi/bin/kiwi -c 'ch' --as=g join" }],
  [{ type: "monitor", command: "[t] sh -c \"kiwi join\"" }],
  [{ type: "monitor", command: "kiwi-join" }],
  [{ type: "monitor", command: "kiwi status; echo join" }],
  [{ type: "monitor", command: "join kiwi" }],
  [{ type: "monitor", command: `[${"t".repeat(32)}] kiwi listen\n[${"t".repeat(33)}] kiwi listen` }],
  [{ type: "monitor", command: "[🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂] kiwi listen" }],
  [{ type: "monitor", command: "[🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂🙂] kiwi listen" }],
  [{ type: "monitor", command: "[a\nb] kiwi listen" }],
  [{ type: "monitor", command: " [x]　kiwi listen " }],
  [{ type: "monitor", command: "[x]kiwi\tjoin" }],
  [{ id: "100001", type: "shell", status: "running", description: "kiwi join" }],
  [{ id: "100001", type: "shell", status: "running", description: " kiwi -c ch --as g listen " }],
  [{ id: "100001", type: "shell", status: "completed", description: "kiwi join" }],
  [{ id: "100001", type: "shell", description: "kiwi join" }],
  [{ id: "100001", type: "shell", status: "running", command: "kiwi join" }],
  [{ id: "100001", type: "shell", status: "running", description: "Join the channel with kiwi join" }],
  [{ id: "100001", type: "monitor", status: "running", description: "kiwi join" }],
];
const SEAT_COMMANDS = [["kiwi listen", "kiwi -c ch --as g listen"], ["kiwi -c ch --as g listen"], ["kiwi join"], []];
const grok = RAW_TASKS.map((raw) => {
  const tasks = backgroundTasks(raw);
  return { raw: raw === undefined ? "(undefined)" : raw, tasks, listens: SEAT_COMMANDS.map((c) => (tasks ? grokMonitorListens(tasks, c) : null)), joins: tasks ? grokMonitorJoins(tasks) : null, shell: SEAT_COMMANDS.map((c) => grokShellListens(raw, c)) };
});
const listenerAsks = { most: LISTENER_ASKS, last: lastReminder({ full: "whole\nü", short: "short" }), next: [null, "", "0", "1", "2", "3", "4", "03", "9999", "10000", "-1", "+1", " 1", "1\n", "1.0", "x", "２"].map((mark) => ({ mark, out: nextListenerAsk(mark) })) };
const bin = shellQuote("/opt/kiwi cli/bin/kiwi");
const listenCommands = ALIASES.concat(["-x", "it's"]).map((alias) => ({ alias, as: alias === "-x" ? "-y" : "g w", bin, mc: "kiwi", out: [COMMANDS.join("kiwi"), COMMANDS.join(`${bin} ${channelOption(alias)} ${asOption(alias === "-x" ? "-y" : "g w")}`), "kiwi listen", `${bin} ${channelOption(alias)} ${asOption(alias === "-x" ? "-y" : "g w")} listen`] }));

// ---- reach ----
const facts = { headless: inHeadless(), hooks: hooksListen(), pi: piInstalled(), mimo: mimoInstalled() };
if (facts.headless || facts.hooks || facts.pi || facts.mimo) throw new Error("the scratch home has an install in it");
const reach: unknown[] = [];
for (const mc of MCS)
  for (const harness of HARNESSES)
    for (const session of [undefined, "", "s-1", "mimo-pid-3"])
      for (const pane of [undefined, "%7"])
        for (const webhook of [false, true])
          for (const waking of [true, false]) {
            const who = { ...(harness ? { harness } : {}), ...(session !== undefined ? { session } : {}) };
            reach.push({ mc, harness: undef(harness), session: undef(session), pane: undef(pane), webhook, waking, headless: false, out: howMessagesReachYou(mc, waking, who, webhook, pane), woken: wokenBy(waking, who, webhook, pane) });
          }
process.env[HEADLESS] = "1";
process.env[SEAT_TOKEN] = "t";
if (!inHeadless()) throw new Error("headless didn't take");
for (const harness of HARNESSES.slice(0, 4))
  for (const waking of [true, false]) reach.push({ mc: "kiwi", harness: undef(harness), session: null, pane: null, webhook: false, waking, headless: true, out: howMessagesReachYou("kiwi", waking, harness ? { harness } : {}, false, undefined), woken: wokenBy(waking, harness ? { harness } : {}, false, undefined) });
delete process.env[HEADLESS];
delete process.env[SEAT_TOKEN];
const listeners = MCS.flatMap((mc) => HARNESSES.map((harness) => ({ mc, harness: undef(harness), start: startListener(mc, harness), how: wakeYourself(mc, harness), background: runInBackground(harness) })));

// ---- wake.ts ----
type Rec = Parameters<typeof wakePath>[0];
const RECORDS: Rec[] = [null];
for (const harness of HARNESSES)
  for (const session of [undefined, "", "s-1", "mimo-pid-3"])
    for (const extra of [{}, { held: true }, { tmux: { pane: "%4" } }, { tmux: { pane: "" } }, { served: true }, { served: true, harnessSession: "k-1" }, { served: true, harnessSession: "" }])
      RECORDS.push({ ...(harness ? { harness } : {}), ...(session !== undefined ? { session } : {}), ...extra });
const wakePaths = RECORDS.flatMap((record) =>
  [false, true].flatMap((hooks) =>
    [false, true].flatMap((webhook) =>
      [{}, { pi: true }, { mimo: true }, { pi: true, mimo: true }].map((ext) => {
        const path = wakePath(record, hooks, webhook, ext);
        return {
          record,
          hooks,
          webhook,
          ext,
          path,
          via: viaOf(path),
          listened: [false, true].flatMap((listening) => [false, true].map((quiet) => listenedPath(path, listening, quiet))),
          pulled: [null, { harness: record?.harness }, { harness: record?.harness, held: true }].flatMap((seat) => [false, true].map((attached) => pulledPath(path, seat, attached))),
        };
      }),
    ),
  ),
);
const VIAS = ["hooks", "pi-extension", "mimo-plugin", "listener", "codex-queue", "opencode-api", "webhook", "kimi-server", "tmux-typing"] as const;
const words = VIAS.map((via) => ({ via, words: wakeWords(via) }));
const isVia = [...VIAS, "", "Hooks", "none", 5, null, "tmux"].map((v) => ({ v, out: isWakeVia(v), inSession: wakesInSession(typeof v === "string" ? v : undefined) }));
const pulls = HARNESSES.map((h) => ({ harness: undef(h), out: pullsWake(h) }));
const WORDS = ["c", "release notes", "it's; rm -rf ~", "--help", "-x", "", "a/b.c@d%e+f=g:h,i-j_k", "ü", "$(boom)", "-'", "x\ny", "🙂"];
const options = WORDS.map((w) => ({ w, channel: channelOption(w), as: asOption(w), prompt: wakePrompt(w, w), key: wakeKey(w, "a") }));
const argvs = ["codex-queue", "opencode-api"].flatMap((via) => ["t", "s p"].flatMap((session) => ["p", "q \"x\"\n🙂 \u0001"].map((prompt) => ({ via, session, prompt, out: wakeArgv(via as never, session, prompt) }))));
const SEATS: unknown[] = [
  null,
  "x",
  [],
  { room: "0123456789abcdef0123456789abcdef", alias: "a", agent: "b", wake: "on" },
  { room: "0123456789abcdef0123456789abcdef", alias: "a", agent: "b", wake: "off", extra: 1 },
  { room: "0123456789ABCDEF0123456789abcdef", alias: "a", agent: "b", wake: "on" },
  { room: "0123456789abcdef0123456789abcde", alias: "a", agent: "b", wake: "on" },
  { room: "0123456789abcdef0123456789abcdef", alias: "", agent: "b", wake: "on" },
  { room: "0123456789abcdef0123456789abcdef", alias: "a", agent: 5, wake: "on" },
  { room: "0123456789abcdef0123456789abcdef", alias: "a", agent: "b", wake: "maybe" },
  { room: "0123456789abcdef0123456789abcdef", alias: "a", agent: "b" },
];
const wakeSeats = SEATS.map((x) => ({ x, out: readWakeSeat(x) }));

// ---- doc wakes ----
const docItems = Array.from({ length: 28 }, (_, n) => docBlock(9, n))
  .concat([
    { key: "task:", th: "t", block: "b", author: "a", text: "", context: "", selection: null, at: 0 },
    { key: "task:12x", th: "t", block: "b", author: "a", text: "x", context: "", selection: "s", at: 0 },
    { key: "task:007", th: "t", block: "b", author: "a", text: "x", context: "", selection: "s", at: 0 },
    { key: "room:#odd", th: "t", block: "b", author: "a", text: `${"🙂".repeat(900)}`, context: `${"🙂".repeat(500)}`, selection: `${"🙂".repeat(300)}`, at: 0 },
    { key: "main", th: "t", block: "b", author: "a", text: "  trim me 　", context: "\n", selection: "\t", at: 0, clock: { task: 3, mover: "m", since: 1, told: 2 } },
  ] as DocWakeItem[]);
const docLines = docItems.flatMap((w) => MCS.map((mc) => ({ w, mc, out: wf(docWakeLine(w, mc)) })));

const out = {
  recorded,
  docSets,
  seatCommands: SEAT_COMMANDS,
  personas: personaCases,
  owed: owedCases,
  crossings,
  nudges,
  followups,
  reminders,
  stopMaxes,
  reasons,
  fittings,
  unreads: UNREADS,
  handOvers,
  handeds,
  seatBudgets,
  starts,
  startTexts,
  heads,
  envelopes,
  kinds,
  styles,
  grok,
  listenerAsks,
  listenCommands,
  reach,
  listeners,
  grokEnds: { shows: GROK_SHOWS, text: GROK_LISTENER_ENDS },
  wakePaths,
  words,
  isVia,
  pulls,
  options,
  argvs,
  wakeSeats,
  docLines,
};
const json = JSON.stringify(out);
await Bun.write(new URL("hooks_k.json.gz", dir), Bun.gzipSync(new TextEncoder().encode(json), { level: 9 }));
console.log(`hooks_k.json.gz: ${recorded.length} states, ${unreadCount} unread hand-overs, ${json.length} bytes before gzip`);
