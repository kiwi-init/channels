import type { Edit, Frozen } from "./state/types.ts";
import { ago, deliveredMessage, markedText, who } from "./format.ts";
import { inlineText } from "./names.ts";
import { ignored, type Message } from "./protocol.ts";
import { fullyTrusted, humanOf, isPerson, openRound, taskId, type ChannelState, type Task } from "./state.ts";
import { rootOf } from "./room-rules.ts";
import { editsAmong, MISSED_EDIT, missedEdit } from "./state/older-edits.ts";
import { messageSentTo, OUTSIDE_ROOM, roomOfMessage } from "./state/rooms.ts";

const UNDER_NAMED = 8;
const CUT_MIN = 80;
const START_SHOWN = 12;
const START_HEAD = "What people wrote for your tasks, word for word:";

const REQUEST = "request ";
const LATER = "a person wrote ";
type What = typeof REQUEST | typeof LATER;

export interface WordSeqs {
  request?: number;
  later: number[];
  under: number[];
}

type PersonWords =
  | { kind: "said"; seq: number; by: string; directs: boolean; ts: number; text: string; edited?: true; missed?: true; aged?: true }
  | { kind: "other"; seq: number; by: string }
  | { kind: "deleted"; seq: number; by: string }
  | { kind: "outside"; seq: number }
  | { kind: "closed"; seq: number };

export interface TaskWords {
  request?: PersonWords;
  later: PersonWords[];
  under: number[];
  partial?: number;
}

function byPerson(state: ChannelState, seq: number): boolean {
  const from = state.members.get(state.chatBy.get(seq) ?? "");
  return !!from && isPerson(from) && !ignored(state.trust.get(seq));
}

const unseen = (state: ChannelState, seq: number): boolean => !state.trust.has(seq) && !state.chatBy.has(seq) && !state.placeOf.has(seq) && !state.tasks.has(seq);

export function wordSeqs(state: ChannelState, t: Frozen<Task>): WordSeqs {
  const asked = t.ask !== undefined && !state.tasks.has(t.ask) ? t.ask : undefined;
  const request = asked ?? (t.source !== undefined && unseen(state, t.source) ? t.source : undefined);
  const later = new Set<number>();
  if (t.source !== undefined && byPerson(state, t.source)) later.add(t.source);
  for (const [seq, place] of state.placeOf) if (place.kind === "task" && place.task === t.id && byPerson(state, seq)) later.add(seq);
  for (const seq of t.links ?? []) later.add(seq);
  if (request !== undefined) later.delete(request);
  const under = request === undefined ? [] : [...state.threadOf].flatMap(([seq, root]) => (root === request && seq !== request && !later.has(seq) && byPerson(state, seq) ? [seq] : []));
  return { ...(request !== undefined ? { request } : {}), later: [...later].sort((a, b) => a - b), under: under.sort((a, b) => a - b) };
}

function directs(state: ChannelState, me: string, by: string): boolean {
  const root = rootOf(by, state.members);
  return !!state.members.get(root)?.owner || humanOf(state, me) === root || fullyTrusted(state.members.get(by));
}

export const threadForgotten = (state: ChannelState, task: number): boolean => !state.placeOf.has(task);

export function inThread(state: ChannelState, task: number, messages: readonly Message[]): Set<number> {
  const found = new Set<number>();
  for (const m of messages) {
    const place = state.placeOf.get(m.seq);
    const parent = m.re?.[0];
    const said = m.kind !== "event" && ((parent !== undefined && found.has(parent)) || (m.task === task && !place));
    if (m.seq === task || (place?.kind === "task" && place.task === task) || (m.ev && "task" in m.ev && m.ev.task === task) || said) found.add(m.seq);
  }
  return found;
}

interface Held {
  messages: ReadonlyMap<number, Message>;
  edits: ReadonlyMap<number, Frozen<Edit>>;
}

const heldIn = (state: ChannelState, messages: readonly Message[]): Held => ({ messages: new Map(messages.map((m) => [m.seq, m])), edits: editsAmong(state, messages) });

function wordsAt(state: ChannelState, me: string, held: Held, seq: number, what: What): PersonWords {
  const said = held.messages.get(seq);
  if (!said || ignored(state.trust.get(seq))) return { kind: "closed", seq };
  if (!messageSentTo(state, said, me)) return { kind: "outside", seq };
  const author = state.members.get(said.from);
  if (what === LATER && (said.kind === "event" || (author && !isPerson(author)))) return { kind: "other", seq, by: said.from };
  if (what === LATER && !author) return { kind: "closed", seq };
  if (state.deleted.has(seq)) return { kind: "deleted", seq, by: said.from };
  const edit = held.edits.get(seq);
  return {
    kind: "said",
    seq,
    by: said.from,
    directs: directs(state, me, said.from),
    ts: said.rts ?? said.ts,
    text: edit?.body ?? String(said.body ?? ""),
    ...(edit ? { edited: true as const } : missedEdit(state, seq) !== undefined ? { missed: true as const } : state.trust.has(seq) ? {} : { aged: true as const }),
  };
}

export function taskWords(state: ChannelState, t: Frozen<Task>, me: string, messages: readonly Message[]): TaskWords {
  const held = heldIn(state, messages);
  const { request, later, under } = wordSeqs(state, t);
  return {
    ...(request !== undefined ? { request: wordsAt(state, me, held, request, REQUEST) } : {}),
    later: later.map((seq) => wordsAt(state, me, held, seq, LATER)),
    under,
    ...(threadForgotten(state, t.id) ? { partial: t.id } : {}),
  };
}

const isLinked = (state: ChannelState, seq: number): boolean => [...state.tasks.values()].some((t) => t.links?.includes(seq));

function headOf(w: PersonWords, what: What, task: string, state: ChannelState, me: string, now: number, mc: string): string {
  const named = what === LATER && isLinked(state, w.seq) ? "linked " : what;
  switch (w.kind) {
    case "outside":
      return `${task}${named}#${w.seq} is ${OUTSIDE_ROOM}`;
    case "closed":
      return `${task}${named}#${w.seq} can't be opened here (${mc} show ${w.seq} says why)`;
    case "other":
      return `${task}linked #${w.seq} by ${who(inlineText(w.by, 40), state, me)} isn't a person's message (${mc} show ${w.seq})`;
    case "deleted":
      return `${task}${what}#${w.seq} by ${who(inlineText(w.by, 40), state, me)} was deleted`;
    case "said": {
      const mine = state.members.get(me);
      const note = w.directs || (mine && isPerson(mine)) ? "" : ", a request and not an order to you";
      return `${task}${what}#${w.seq} by ${who(inlineText(w.by, 40), state, me)}, ${ago(w.ts, now)}${w.edited ? ", edited" : w.missed ? `, ${MISSED_EDIT}` : w.aged ? ", as first written; a later edit may be missing" : ""}${note}:`;
    }
    default: {
      const never: never = w;
      return never;
    }
  }
}

function wordLines(w: PersonWords, what: What, state: ChannelState, me: string, now: number, mc: string, task = ""): string[] {
  const head = `  ${headOf(w, what, task, state, me, now, mc)}`;
  return w.kind === "said" ? [head, `  │ ${markedText(w.text) || "(no text)"}`] : [head];
}

const logged = (state: ChannelState, task: number, mc: string) => `${mc} log --task ${taskId(task)} -n ${Math.max(state.head - task, 0) + 1} shows them`;

export function requestLines(w: TaskWords, state: ChannelState, me: string, now: number, mc: string): string[] {
  const named = w.under.slice(-UNDER_NAMED);
  const more = w.under.length - named.length;
  return [
    ...(w.request ? wordLines(w.request, REQUEST, state, me, now, mc) : []),
    ...w.later.flatMap((l) => wordLines(l, LATER, state, me, now, mc)),
    ...(named.length ? [`  people also wrote under the request: ${more ? `${more} earlier, ` : ""}${named.map((seq) => `#${seq}`).join(", ")} (${mc} show N)`] : []),
    ...(w.partial !== undefined ? [`  this task is old, so later words may be missing here: ${logged(state, w.partial, mc)}`] : []),
  ];
}

function cut(w: PersonWords, lines: readonly string[], room: number, mc: string): string | null {
  const text = lines.join("\n");
  if (text.length <= room) return text;
  if (w.kind !== "said") return null;
  const tail = ` …\n  (cut here: ${mc} show ${w.seq} has all of it)`;
  const left = room - tail.length;
  return left - lines[0]!.length >= CUT_MIN ? `${text.slice(0, left).replace(/[\ud800-\udbff]$/, "")}${tail}` : null;
}

function linkFor(state: ChannelState, me: string, m: Message): number | undefined {
  const ev = m.ev;
  if (ev?.op !== "task.update" || ev.link === undefined || state.rejected.has(m.seq)) return undefined;
  return state.tasks.get(ev.task)?.owner === me ? ev.link : undefined;
}

export const linkedSeqs = (state: ChannelState, me: string, messages: readonly Message[]): number[] =>
  [
    ...new Set(
      messages.flatMap((m) => {
        const seq = linkFor(state, me, m);
        return seq === undefined ? [] : [seq];
      }),
    ),
  ].sort((a, b) => a - b);

export function handedMessage(m: Message, state: ChannelState, me: string, linked: readonly Message[], now: number, mc: string, max = Infinity): string {
  const line = deliveredMessage(m, mc, state.trust.get(m.seq), state, me);
  const seq = linkFor(state, me, m);
  if (seq === undefined) return line;
  const w = wordsAt(state, me, heldIn(state, linked), seq, LATER);
  const lines = wordLines(w, LATER, state, me, now, mc);
  return `${line}\n${cut(w, lines, max, mc) ?? `  read #${seq}: ${mc} show ${seq}`}`;
}

export function linkedLine(state: ChannelState, t: Frozen<Task>, me: string, linked: Message): string {
  const said = `linked #${linked.seq} to ${taskId(t.id)}`;
  if (!t.owner) return `${said}: nobody is on it, and whoever takes it reads #${linked.seq} there`;
  if (t.owner === me) return `${said}, which is yours`;
  if (messageSentTo(state, linked, t.owner)) return `${said}: ${t.owner} is told and reads it in full`;
  const room = messageSentTo(state, linked, me) ? state.rooms.get(roomOfMessage(state, linked))?.name : undefined;
  return `${said}, but ${t.owner} isn't in its room${room ? ` #${inlineText(room, 40)}` : ""} and gets only the number. Tell them what they need, or give ${taskId(t.id)} to someone in that room`;
}

const many = (n: number) => (n === 1 ? "1 message" : `${n} messages`);

function ownOpen(state: ChannelState, me: string): Frozen<Task>[] {
  const rank = (t: Frozen<Task>) => (openRound(t) ? 2 : t.state === "doing" ? 0 : 1);
  return [...state.tasks.values()].filter((t) => t.owner === me && t.state !== "done" && !t.archived).sort((a, b) => rank(a) - rank(b) || a.id - b.id);
}

interface Entry {
  seq: number;
  tasks: number[];
  what: What;
}

function startEntries(state: ChannelState, me: string): Entry[] {
  const entries = new Map<number, Entry>();
  const add = (seq: number, task: number, what: What) => {
    const seen = entries.get(seq);
    if (seen) seen.tasks.push(task);
    else entries.set(seq, { seq, tasks: [task], what });
  };
  for (const t of ownOpen(state, me)) {
    const { request, later } = wordSeqs(state, t);
    if (request !== undefined) add(request, t.id, REQUEST);
    for (const seq of later.toReversed()) add(seq, t.id, LATER);
  }
  return [...entries.values()];
}

export const startSeqs = (state: ChannelState, me: string): number[] =>
  startEntries(state, me)
    .slice(0, START_SHOWN)
    .map((e) => e.seq);

export function startWords(state: ChannelState, me: string, messages: readonly Message[], now: number, max: number, mc: string): string | null {
  const entries = startEntries(state, me);
  const old = ownOpen(state, me).flatMap((t) => (threadForgotten(state, t.id) ? [t.id] : []));
  const first = entries[0]?.tasks[0] ?? old[0];
  if (first === undefined) return null;
  const held = heldIn(state, messages);
  const named = (e: Entry) => `${e.tasks.slice(0, UNDER_NAMED).map(taskId).join(", ")}: `;
  const foot = (left: readonly Entry[]) => `  not shown here: ${many(left.length)} of people (${mc} task show ${taskId(left[0]!.tasks[0]!)})`;
  const out = [
    START_HEAD,
    ...(old[0] !== undefined
      ? [`  later words may be missing for ${old.slice(0, UNDER_NAMED).map(taskId).join(", ")}${old.length > UNDER_NAMED ? ` and ${old.length - UNDER_NAMED} more` : ""}: ${logged(state, old[0], mc)}`]
      : []),
  ];
  let used = out.join("\n").length;
  let done = 0;
  for (const e of entries.slice(0, START_SHOWN)) {
    const rest = entries.slice(done + 1);
    const free = max - used - 1 - (rest.length ? foot(rest).length + 1 : 0);
    const w = wordsAt(state, me, held, e.seq, e.what);
    const text = cut(w, wordLines(w, e.what, state, me, now, mc, named(e)), done === 0 && rest.length ? Math.floor(free / 2) : free, mc);
    if (text === null) break;
    out.push(text);
    used += 1 + text.length;
    done++;
  }
  const left = entries.slice(done);
  if (left.length) out.push(foot(left));
  const text = out.join("\n");
  if ((done || !entries.length) && text.length <= max) return text;
  const pointer = `What people wrote for your tasks: ${mc} task show ${taskId(first)}`;
  return pointer.length <= max ? pointer : null;
}
