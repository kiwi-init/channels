import * as Effect from "effect/Effect";
import { docWakeLine } from "../agent/docs.ts";
import { pendingDocWakes, tellDocWakes } from "../config/doc-wakes.ts";
import { writeSync } from "node:fs";
import { join } from "node:path";
import type { Relay } from "@kiwi/core/client.ts";
import { openSession, type AgentSession } from "../agent.ts";
import type { Delivery } from "../agent/shared.ts";
import { briefText, COMMANDS } from "../brief.ts";
import { detectWhere } from "../card.ts";
import { contextLineOn, home, loadConfig, type ChannelConfig } from "../config.ts";
import { wakeHooked, wakeOn } from "../daemon/reach.ts";
import { appendRotated } from "../daemon/wake.ts";
import { charterLines, handedNote, holdLine, leadLine, messageHead } from "@kiwi/core/format.ts";
import { agyModelName } from "../harness.ts";
import { kimiServer } from "../kimi-server.ts";
import { forgetDeparted, here, type Binding, type Here } from "../seats.ts";
import { tmuxPlaceFrom } from "../tmux-pane.ts";
import { REENTRY_MAX, reentryText } from "@kiwi/core/reentry.ts";
import { handedMessage } from "@kiwi/core/request.ts";
import { humanOf, type ChannelState } from "@kiwi/core/state.ts";
import type { SnapshotFacts } from "@kiwi/core/task-snapshot.ts";
import { sentTo } from "@kiwi/core/room-rules.ts";
import { asOption, channelOption } from "@kiwi/core/wake.ts";
import { crossing, noteOverLine, nudgeShort, nudgeText, openTasksOf, overLine } from "./context-line.ts";
import { noteOwedShown, owedMark, owedShown, owedText } from "./checkpoint-ask.ts";
import { owedBy } from "@kiwi/core/state/checkpoint-asks.ts";
import { commitDelivered, noteHeard } from "./delivered.ts";
import { isRecord } from "./files.ts";
import { loopDelivery } from "./loop-wait.ts";
import { LISTENER_ASKS, lastReminder, listenerAsked, nextListenerAsk, noteListenerAsk, noteListenerHeard } from "./listener-asks.ts";
import { liveListeners, refreshListeners } from "./listeners.ts";
import { notePersonaTold, personaChange, personaMark, personaTold } from "./persona-line.ts";
import { howMessagesReachYou, startListener, wakeYourself } from "./reach.ts";
import { mcBin, mcFor } from "./self.ts";

const MAX_CONTEXT = 6_000;

export function stopStyle(input: { hook_event_name?: string; status?: string; loop_count?: number }): "cursor" | "gemini" | "block" {
  if (input.hook_event_name === "AfterAgent") return "gemini";
  if (input.hook_event_name === "Stop") return "block";
  if (input.status != null || typeof input.loop_count === "number") return "cursor";
  return "block";
}

export function cursorStopFollowup(alias: string, mc: string, unread: boolean, max = Number.POSITIVE_INFINITY): string | null {
  if (!unread) return null;
  const full = `Unread Kiwi messages (${alias}). Run \`${mc} listen --now\`, answer with \`${mc} reply N "…"\`, then continue.`;
  if (full.length <= max) return full;
  const short = `Unread Kiwi messages (${alias}): \`${mc} listen --now\`.`;
  if (short.length <= max) return short;
  const bare = `Unread Kiwi messages: \`${mc} listen --now\`.`;
  return bare.length <= max ? bare : null;
}

export interface HookInput {
  session_id?: string;
  source?: string;
  cwd?: string;
  stop_hook_active?: boolean;
  hook_event_name?: string;
  hookEventName?: string;
  status?: string;
  loop_count?: number;
  composer_mode?: string;
  is_background_agent?: boolean;
  reason?: string;
  backgroundTasks?: unknown;
  model?: unknown;
  conversation_id?: unknown;
  cursor_version?: unknown;
  transcript_path?: unknown;
  landed?: unknown;
  refused?: unknown;
  conversationId?: unknown;
  workspacePaths?: unknown;
  modelName?: unknown;
  terminationReason?: unknown;
  continuationActive?: unknown;
}

export function fromAgy(input: HookInput): HookInput {
  const session = typeof input.conversationId === "string" && input.conversationId ? input.conversationId : undefined;
  const workspace = Array.isArray(input.workspacePaths) ? input.workspacePaths.find((p): p is string => typeof p === "string" && p !== "") : undefined;
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : workspace;
  const model = agyModelName(input.modelName);
  const active = input.continuationActive === true || input.stop_hook_active === true;
  return {
    ...input,
    ...(session ? { session_id: session } : {}),
    ...(cwd ? { cwd } : {}),
    ...(model ? { model } : {}),
    ...(active ? { stop_hook_active: true } : {}),
  };
}

export function freshAt(input: Pick<HookInput, "source">, now: number): number | null {
  return input.source === "resume" ? null : now;
}

export interface BackgroundTask {
  type: string;
  text: string;
}

export function backgroundTasks(raw: unknown): BackgroundTask[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((t) => {
    if (!isRecord(t)) return [];
    const type = typeof t.type === "string" ? t.type : typeof t.kind === "string" ? t.kind : null;
    const text = [t.command, t.description, t.displayCommand, t.display_command].filter((x) => typeof x === "string").join("\n");
    return type === null ? [] : [{ type, text }];
  });
}

export function grokShellListens(raw: unknown, commands: readonly string[]): boolean {
  if (!Array.isArray(raw)) return false;
  return raw.some((t) => isRecord(t) && t.type === "shell" && t.status === "running" && typeof t.description === "string" && ["kiwi join", ...commands].includes(t.description.trim()));
}

const TAGGED = /^\[[^\]\n]{1,32}\]\s*/;

export function grokMonitorListens(tasks: readonly BackgroundTask[], commands: readonly string[]): boolean {
  return tasks.some((t) => t.type === "monitor" && t.text.split("\n").some((line) => commands.includes(line.trim().replace(TAGGED, ""))));
}

const runsKiwiJoin = (line: string): boolean => {
  const words = line
    .replace(TAGGED, "")
    .split(/[\s'"=;&|()]+/)
    .filter(Boolean);
  const at = words.findIndex((w) => w === "kiwi" || w.endsWith("/kiwi"));
  return at >= 0 && words.slice(at + 1).includes("join");
};

function grokMonitorJoins(tasks: readonly BackgroundTask[]): boolean {
  return tasks.some((t) => t.type === "monitor" && t.text.split("\n").some(runsKiwiJoin));
}

const LOGGED_CHARS = 300;

function noteStop(b: Binding, harness: string, text: string): void {
  try {
    appendRotated(join(home(), "stop.log"), `${new Date().toISOString()}\t${b.alias}\t${b.as}\t${harness}: ${text}\n`);
  } catch {
    // A home Kiwi can't write to keeps no stop log; the stop is answered all the same.
  }
}

const noteGrok = (b: Binding, text: string): void => noteStop(b, "grok", text);

function noteUnheard(b: Binding, tasks: readonly BackgroundTask[], commands: readonly string[]): void {
  const monitors = tasks.filter((t) => t.type === "monitor").map((t) => JSON.stringify(t.text.slice(0, LOGGED_CHARS)));
  noteGrok(b, `no listener among ${monitors.length} monitors\t${monitors.join(" ")}\twanted ${JSON.stringify(commands)}`);
}

const LISTENER_SETTLE_MS = 1_500;

type ListenCheck = { kind: "skip" } | { kind: "check"; listens: () => boolean; settles: boolean; asks: boolean };

function listenCheck(input: HookInput, b: Binding, who: Here, mc: string): ListenCheck {
  if (who.harness === "kimi" || who.harness === "cursor" || who.harness === "zcode" || who.harness === "agy") {
    if (who.harness === "kimi" && kimiServer(who.pid)) return { kind: "skip" };
    if (who.harness === "agy" && tmuxPlaceFrom(process.env).tmux) return { kind: "skip" };
    const heard = () => liveListeners().some((l) => l.alias === b.alias && l.as === b.as && ((!!who.session && l.session === who.session) || (!!who.pid && l.pid === who.pid)));
    return { kind: "check", listens: heard, settles: true, asks: !(who.harness === "agy" && input.stop_hook_active) };
  }
  if (who.harness !== "grok") return { kind: "skip" };
  if (input.stop_hook_active) {
    noteGrok(b, "listener check skipped: stop_hook_active");
    return { kind: "skip" };
  }
  const tasks = backgroundTasks(input.backgroundTasks);
  if (!tasks) {
    const listens = () => {
      const heard = liveListeners().some((l) => l.alias === b.alias && l.as === b.as);
      if (!heard) noteGrok(b, "no backgroundTasks; no live listener");
      return heard;
    };
    return { kind: "check", listens, settles: false, asks: true };
  }
  const full = `${mcBin()} ${channelOption(b.alias)} ${asOption(b.as)}`;
  const commands = [COMMANDS.join(mc), COMMANDS.join(full), `${mc} listen`, `${full} listen`];
  const seatListensHere = () => !!who.session && liveListeners().some((l) => l.alias === b.alias && l.as === b.as && l.session === who.session);
  const listens = () => {
    const heard = grokMonitorListens(tasks, commands) || ((grokMonitorJoins(tasks) || grokShellListens(input.backgroundTasks, commands)) && seatListensHere());
    if (!heard) noteUnheard(b, tasks, commands);
    return heard;
  };
  return { kind: "check", listens, settles: false, asks: true };
}

export interface Reminder {
  full: string;
  short: string;
}

const rearmText = Effect.fn("Hooks.rearmText")(function* (input: HookInput, b: Binding, who: Here, mc: string) {
  const how = wakeYourself(mc, who.harness);
  const start = startListener(mc, who.harness);
  if (!how || !start || !wakeOn(loadConfig(), b.alias, b.as)) return null;
  const check = listenCheck(input, b, who, mc);
  if (check.kind === "skip") return null;
  const heard = Effect.sync(() => {
    noteListenerHeard(b.alias, b.as, who);
    return null;
  });
  if (check.listens()) return yield* heard;
  if (!check.asks) return null;
  if (check.settles) {
    yield* Effect.sleep(LISTENER_SETTLE_MS);
    yield* Effect.promise(() => refreshListeners());
    if (check.listens()) return yield* heard;
  }
  const ask = nextListenerAsk(listenerAsked(b.alias, b.as, who));
  if (typeof ask !== "number" || !noteListenerAsk(b.alias, b.as, who, ask)) {
    noteStop(b, who.harness ?? "agent", ask === "enough" ? `asked ${LISTENER_ASKS} times for a listener and none came: the turn may end` : "couldn't count the asks for a listener: the turn may end");
    return null;
  }
  const subagent = who.harness === "kimi" ? " If you are a subagent, ignore this and end your turn." : "";
  const reminder: Reminder = {
    full: `Before you end this turn: no Kiwi listener of yours is running for ${b.alias}, so nothing would wake you when a message for you arrives.${subagent}\n${how}`,
    short: `Before you end this turn: no Kiwi listener of yours is running for ${b.alias}.${subagent} ${start}`,
  };
  return ask === LISTENER_ASKS ? lastReminder(reminder) : reminder;
});

export function fitReminder(r: Reminder | null, budget: number): string | null {
  if (!r) return null;
  if (r.full.length <= budget) return r.full;
  if (r.short.length <= budget) return r.short;
  return budget > 2 ? `${r.short.slice(0, budget - 2)} …` : null;
}

export function stopUnreadMax(head: string, reminder: string | null, budget: number): number {
  return Math.max(0, Math.min(MAX_CONTEXT, budget - head.length - 1 - (reminder ? reminder.length + 2 : 0)));
}

export function cursorFollow(alias: string, mc: string, unread: boolean, reminder: Reminder | null, budget: number): string {
  const nudge = cursorStopFollowup(alias, mc, unread, budget);
  const rearm = fitReminder(reminder, budget - (nudge ? nudge.length + 2 : 0));
  return [nudge, rearm].filter((t) => t !== null).join("\n\n");
}

const SNAPSHOT_MS = 600;
const SNAPSHOT_MIN_MS = 150;
export const STOP_SNAPSHOTS_BY_MS = 1_400;

export interface SnapshotSession<R> {
  me: string;
  state: () => Effect.Effect<{ state: ChannelState }, unknown, R>;
  taskSnapshot: (task: number, facts: SnapshotFacts) => Effect.Effect<unknown, unknown, R>;
}

const saveSnapshots = <R>(s: SnapshotSession<R>, dir: string) =>
  Effect.gen(function* () {
    const { state } = yield* s.state();
    const { snapshotsDue } = yield* Effect.promise(() => import("./snapshot.ts"));
    for (const { task, facts } of yield* snapshotsDue(state, s.me, dir)) yield* Effect.ignore(s.taskSnapshot(task, facts));
  });

export function snapshotBudget(elapsed: number): number {
  const left = Math.min(SNAPSHOT_MS, STOP_SNAPSHOTS_BY_MS - elapsed);
  return left >= SNAPSHOT_MIN_MS ? left : 0;
}

export const snapshotsAfter = <R>(s: SnapshotSession<R>, dir: string, elapsed = performance.now()): Effect.Effect<void, never, R> => {
  const budget = snapshotBudget(elapsed);
  return budget ? saveSnapshots(s, dir).pipe(Effect.timeoutOption(budget), Effect.ignoreCause) : Effect.void;
};

const contextNudge = Effect.fn("Hooks.contextNudge")(function* (input: HookInput, s: AgentSession, who: Here, mc: string, budget: number) {
  if (!contextLineOn(loadConfig())) return null;
  const session = who.session;
  const file = input.transcript_path;
  if ((who.harness !== "claude" && who.harness !== "codex") || !session || typeof file !== "string" || !file) return null;
  const { claudeContext, codexContext } = yield* Effect.promise(() => import("../harness.ts"));
  const read = who.harness === "codex" ? codexContext : claudeContext;
  const context = yield* Effect.sync(() => {
    try {
      return read(file);
    } catch {
      // A transcript that can't be read says nothing about the context: no nudge, the line's state kept.
      return undefined;
    }
  });
  const over = overLine(s.alias, s.me, session);
  const next = crossing(context?.used, over);
  if (!next.over && over) noteOverLine(s.alias, s.me, session, false);
  if (!next.nudge || !context || input.stop_hook_active) return null;
  const { state } = yield* s.state();
  const tasks = openTasksOf(state, s.me);
  const lead = state.lead === s.me;
  const text = [nudgeText(context, tasks, mc, lead), nudgeShort(tasks, mc, lead)].find((t) => t !== null && t.length <= budget);
  if (!text) return null;
  return { text, shown: Effect.sync(() => noteOverLine(s.alias, s.me, session, true, state.head)) };
});

const checkpointNudge = Effect.fn("Hooks.checkpointNudge")(function* (s: AgentSession, who: Here, mc: string, budget: number) {
  const { state } = yield* s.state();
  const owed = owedBy(state, s.me, Date.now());
  if (!owed) return null;
  const session = who.session ?? "none";
  const mark = owedMark(owed);
  if (owedShown(s.alias, s.me, session) === mark) return null;
  const text = owedText(owed, mc);
  if (!text || text.length > budget) return null;
  return { text, shown: Effect.sync(() => noteOwedShown(s.alias, s.me, session, mark)) };
});

const personaNews = Effect.fn("Hooks.personaNews")(function* (s: AgentSession, who: Here, mc: string, max: number) {
  const session = who.session;
  if (!session) return null;
  const { state } = yield* s.state();
  const now = state.members.get(s.me)?.persona;
  const text = personaChange(personaTold(s.alias, s.me, session), now, mc, max);
  if (!text) return null;
  const mark = personaMark(now);
  return { text, shown: Effect.sync(() => notePersonaTold(s.alias, s.me, session, mark)) };
});

export function stopReason(head: string, unread: string, reminder: string | null): string {
  return [unread ? `${head}\n${unread}` : null, reminder].filter((t) => t !== null).join("\n\n");
}

export function fitting(lines: readonly string[], max = MAX_CONTEXT): { count: number; text: string } {
  let count = 0;
  let size = 0;
  for (const line of lines) {
    const next = size + (count ? 1 : 0) + line.length;
    if (next > max) break;
    size = next;
    count += 1;
  }
  const first = lines[0];
  if (!count && first !== undefined) return { count: 1, text: `${first.slice(0, max)} …` };
  return { count, text: lines.slice(0, count).join("\n") };
}

function moreNote(rest: number, mc: string): string {
  return `… ${rest} more unread: they come next, or run \`${mc} listen --now\``;
}

export const CLIP_MIN = 1_000;

function whole(lines: readonly string[], max: number): number {
  let count = 0;
  let size = 0;
  for (const line of lines) {
    const next = size + (count ? 1 : 0) + line.length;
    if (next > max) break;
    size = next;
    count += 1;
  }
  return count;
}

export interface Unread {
  line: string;
  seq: number;
  head: number;
}

export function withHanded(text: string, note: string | null): string {
  return note === null || !text ? text : `${text}\n${note}`;
}

export function handOver(unread: readonly Unread[], max: number, mc: string): { count: number; text: string } {
  const total = unread.length;
  const lines = unread.map((u) => u.line);
  const first = unread[0];
  if (first === undefined) return { count: 0, text: "" };
  if (whole(lines, max) === total) return { count: total, text: lines.join("\n") };
  const count = whole(lines, max - 1 - moreNote(total, mc).length);
  if (count > 0) return { count, text: [...lines.slice(0, count), moreNote(total - count, mc)].join("\n") };
  const cut = `(#${first.seq} is cut here: ${mc} show ${first.seq} --raw has all of it)`;
  const after = total > 1 ? [moreNote(total - 1, mc)] : [];
  const room = max - 2 - 1 - cut.length - after.reduce((n, a) => n + 1 + a.length, 0);
  if (room >= first.head + CLIP_MIN) return { count: 1, text: [`${first.line.slice(0, room)} …`, cut, ...after].join("\n") };
  const waiting = moreNote(total, mc);
  return { count: 0, text: waiting.length <= max ? waiting : "" };
}

export const unreadText = Effect.fn("Hooks.unreadText")(function* (s: AgentSession, mc: string, max = MAX_CONTEXT, d: Delivery = {}) {
  const { messages, state, commit } = yield* s.unread(d);
  const linked = yield* s.linkedMessages(messages, state);
  const docs = pendingDocWakes(s.alias, s.me);
  const waits = handedNote(state, s.me, mc);
  const hand = handOver(
    [
      ...messages.map((m) => ({
        line: handedMessage(m, state, s.me, linked, Date.now(), mc, Math.floor(max / 2)),
        seq: m.seq,
        head: messageHead(m, state.trust.get(m.seq), state, s.me).length + 2,
      })),
      ...docs.map((w) => {
        const line = docWakeLine(w, mc);
        return { line, seq: 0, head: (line.split("\n")[0] ?? "").length + 2 };
      }),
    ],
    Math.max(0, max - (waits === null ? 0 : waits.length + 1)),
    mc,
  );
  const shownMessages = messages.slice(0, hand.count);
  const shownDocs = docs.slice(0, Math.max(0, hand.count - messages.length));
  const rest = messages.length - shownMessages.length;
  const last = shownMessages.at(-1);
  const shown = Effect.andThen(
    !rest ? commit() : last ? commit(last.seq) : Effect.void,
    Effect.sync(() => {
      noteHeard(
        here().session,
        s.alias,
        s.me,
        shownMessages.map((m) => m.seq),
      );
      tellDocWakes(
        s.alias,
        s.me,
        shownDocs.map((w) => w.block),
      );
    }),
  );
  const note = handedNote(
    state,
    s.me,
    mc,
    shownMessages.map((m) => m.seq),
  );
  return { text: withHanded(hand.text, note), shown, messages: shownMessages.length };
});

export type AnswerKind = "cursor-start" | "start" | "gemini-prompt" | "agy-inject" | "prompt" | "followup" | "block" | "deny" | "agy-continue";

export interface Answer {
  kind: AnswerKind;
  text: string;
  shown: Effect.Effect<void, never, Relay>;
}

function envelope(kind: AnswerKind, texts: readonly string[]): string {
  switch (kind) {
    case "cursor-start":
      return JSON.stringify({ additional_context: texts.join("\n\n") });
    case "start":
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: texts.join("\n\n") } });
    case "gemini-prompt":
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "BeforeAgent", additionalContext: texts.join("\n\n") } });
    case "agy-inject":
      return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: texts.join("\n\n") } }] });
    case "agy-continue":
      return JSON.stringify({ decision: "continue", reason: texts.join("\n\n") });
    case "prompt":
      return texts.join("\n\n");
    case "followup":
      return JSON.stringify({ followup_message: texts.join(" ") });
    case "block":
    case "deny":
      return JSON.stringify({ decision: kind, reason: texts.join("\n\n") });
  }
}

export function answered(kind: AnswerKind, text: string, shown: Effect.Effect<void, never, Relay> = Effect.void): Answer {
  return { kind, text, shown };
}

export function kimiReason(answers: readonly Pick<Answer, "kind" | "text">[]): string {
  return answers.map((a) => a.text).join("\n\n");
}

export function tellKimi(reason: string): number {
  try {
    writeSync(2, `${reason}\n`);
    return 2;
  } catch {
    return 0;
  }
}

export function printed<A extends Pick<Answer, "kind">>(answers: readonly A[]): A[] {
  const [first] = answers;
  return first ? answers.filter((a) => a.kind === first.kind) : [];
}

export function hookOutput(answers: readonly Pick<Answer, "kind" | "text">[]): string | null {
  const [first] = answers;
  if (!first) return null;
  return envelope(
    first.kind,
    printed(answers).map((a) => a.text),
  );
}

export const HOOK_CONTEXT_MAX = 9_500;
const UNREAD_FLOOR = 1_500;
const REENTRY_MIN = 200;
function unreadHead(alias: string): string {
  return `Unread messages for you (${alias}):`;
}

export function seatBudget(seats: number): number {
  return Math.floor(HOOK_CONTEXT_MAX / Math.max(1, seats)) - 2;
}

export function startContext(alias: string, brief: string, reentry: string | null, unread: string): string {
  return [brief, ...(reentry ? ["", reentry] : []), ...(unread ? ["", unreadHead(alias), unread] : [])].join("\n");
}

export function startBudgets(alias: string, budget: number, brief: number): { reentry: number; unread: (reentry: number) => number } {
  const room = budget - brief;
  const reentry = Math.min(REENTRY_MAX, room - UNREAD_FLOOR - 2);
  return {
    reentry: reentry >= REENTRY_MIN ? reentry : 0,
    unread: (used) => Math.max(0, Math.min(MAX_CONTEXT, room - (used ? used + 2 : 0) - unreadHead(alias).length - 3)),
  };
}

function promptHead(alias: string): string {
  return `New Kiwi Channels messages for you (${alias}):`;
}

function startKind(input: HookInput, who: Here): AnswerKind {
  if (who.harness === "agy") return "agy-inject";
  if (input.hook_event_name === "sessionStart" || input.composer_mode != null || typeof input.is_background_agent === "boolean") return "cursor-start";
  return "start";
}

function promptKind(input: HookInput, who: Here): AnswerKind {
  if (input.hook_event_name === "BeforeAgent") return "gemini-prompt";
  if (who.harness === "agy") return "agy-inject";
  return "prompt";
}

function stopKind(input: HookInput, who: Here): AnswerKind | null {
  const style = stopStyle(input);
  if (style === "cursor") return input.status && input.status !== "completed" ? null : "followup";
  if (who.harness === "grok" && input.reason !== undefined && input.reason !== "end_turn") return null;
  if (who.harness === "agy" && input.terminationReason !== undefined && input.terminationReason !== "NO_TOOL_CALL") return null;
  return style === "gemini" ? "deny" : who.harness === "agy" ? "agy-continue" : "block";
}

export function noticeKind(event: string, input: HookInput, who: Here): AnswerKind | null {
  if (event === "stop") return stopKind(input, who);
  if (who.harness === "grok") return null;
  if (event === "session-start") return startKind(input, who);
  if (event === "prompt") return promptKind(input, who);
  return null;
}

export const answer = Effect.fn("Hooks.answer")(function* (event: string, input: HookInput, b: Binding, cfg: ChannelConfig, who: Here, budget = HOOK_CONTEXT_MAX) {
  if (who.harness === "grok" && (event === "session-start" || event === "prompt")) return null;
  const mc = mcFor(b.alias, b.as, input.cwd ?? process.cwd(), who);
  const s = yield* openSession(b.alias, cfg, b.as);
  if (who.session) yield* commitDelivered(s, who.session, who.harness === "claude" ? who.pid : undefined);
  if (event === "prompt" || event === "stop") yield* Effect.ignoreCause(s.refreshWhere(detectWhere(input.cwd ?? process.cwd())));

  if (event === "session-start") {
    const fresh = freshAt(input, Date.now());
    if (fresh !== null) yield* Effect.ignoreCause(s.markFresh(detectWhere(input.cwd ?? process.cwd()), fresh));
    yield* Effect.ignoreCause(s.refreshSession(who));
    const { state, messages } = yield* s.state();
    forgetDeparted(b.alias, state.members.values());
    const seat = state.members.get(b.as);
    const local = loadConfig();
    const listen = howMessagesReachYou(mc, wakeOn(local, b.alias, b.as), who, wakeHooked(local, b.alias, b.as));
    const said = briefText({
      alias: b.alias,
      agent: b.as,
      mc,
      listen,
      human: humanOf(state, b.as),
      hold: holdLine(state),
      memberRooms: [...state.rooms.values()].flatMap((r) => (r.members && !r.dm && !r.self && sentTo(r, b.as, state.members) ? [r.name] : [])),
      charter: charterLines(state),
      lead: leadLine(state, b.as),
      scopes: seat?.scopes,
      ...(seat?.persona ? { persona: seat.persona } : {}),
      contextLine: contextLineOn(local),
    });
    const missing = s.missingPrivate();
    const brief = missing ? `${said}\n${missing}` : said;
    const budgets = startBudgets(b.alias, budget, brief.length);
    const reentry = fresh === null || budgets.reentry === 0 ? null : reentryText(state, b.as, Date.now(), budgets.reentry, mc, yield* s.startMessages(messages, state));
    const unreadMax = budgets.unread(reentry?.length ?? 0);
    const unread = unreadMax > 0 ? yield* unreadText(s, mc, unreadMax) : { text: "", shown: Effect.void };
    const additionalContext = startContext(b.alias, brief, reentry, unread.text);
    const session = who.session;
    const shown = session
      ? Effect.andThen(
          Effect.sync(() => notePersonaTold(b.alias, b.as, session, personaMark(seat?.persona))),
          unread.shown,
        )
      : unread.shown;
    return answered(startKind(input, who), additionalContext, shown);
  }

  if (event === "prompt") {
    const head = promptHead(b.alias);
    const persona = yield* personaNews(s, who, mc, Math.min(MAX_CONTEXT, budget));
    const unread = yield* unreadText(s, mc, Math.max(0, Math.min(MAX_CONTEXT, budget - head.length - 1 - (persona ? persona.text.length + 2 : 0))), loopDelivery());
    if (!unread.text && !persona) return yield* Effect.as(unread.shown, null);
    const text = [persona?.text ?? null, unread.text ? [head, unread.text].join("\n") : null].filter((t) => t !== null).join("\n\n");
    const shown = persona ? Effect.andThen(persona.shown, unread.shown) : unread.shown;
    return answered(promptKind(input, who), text, shown);
  }

  if (event === "stop") {
    const out = yield* stopDuties(input, s, b, who, mc, budget);
    yield* snapshotsAfter(s, input.cwd ?? process.cwd());
    return out;
  }
  return null;
});

const stopDuties = Effect.fn("Hooks.stopDuties")(function* (input: HookInput, s: AgentSession, b: Binding, who: Here, mc: string, budget: number) {
  {
    const kind = stopKind(input, who);
    if (kind === null) return null;
    if (kind === "followup") {
      const { messages, state } = yield* s.state();
      const unread = (yield* s.unreadAt(state, messages, loopDelivery())).unread > 0 || pendingDocWakes(b.alias, b.as).length > 0;
      const follow = cursorFollow(b.alias, mc, unread, yield* rearmText(input, b, who, mc), budget);
      return follow ? answered("followup", follow) : null;
    }
    const stopHead = `Before stopping: unread Kiwi Channels messages for you (${b.alias}). Handle them (answer with \`${mc} reply N "…"\`):`;
    const nudge = yield* contextNudge(input, s, who, mc, budget);
    const owed = yield* checkpointNudge(s, who, mc, budget - (nudge ? nudge.text.length + 2 : 0));
    const nudged = (nudge ? nudge.text.length + 2 : 0) + (owed ? owed.text.length + 2 : 0);
    const persona = yield* personaNews(s, who, mc, budget - nudged);
    const rearm = fitReminder(yield* rearmText(input, b, who, mc), budget - nudged - (persona ? persona.text.length + 2 : 0));
    const reminder = [nudge?.text ?? null, owed?.text ?? null, rearm].filter((t) => t !== null).join("\n\n") || null;
    const unreadMax = stopUnreadMax(stopHead, [persona?.text ?? null, reminder].filter((t) => t !== null).join("\n\n") || null, budget);
    const unread = unreadMax > 0 ? yield* unreadText(s, mc, unreadMax, loopDelivery()) : { text: "", shown: Effect.void, messages: 0 };
    const head = unread.messages ? stopHead : `Before stopping: unread lines for you in Kiwi Channels (${b.alias}) that aren't messages. Each says what to do next:`;
    const reason = [persona?.text ?? null, stopReason(head, unread.text, reminder) || null].filter((t) => t !== null).join("\n\n");
    const told = persona ? Effect.andThen(persona.shown, unread.shown) : unread.shown;
    const marked = owed ? Effect.andThen(owed.shown, told) : told;
    const shown = nudge ? Effect.andThen(nudge.shown, marked) : marked;
    if (reason) return answered(kind, reason, shown);
    yield* unread.shown;
  }
  return null;
});
