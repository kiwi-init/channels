import type { Frozen } from "./types.ts";
import { mentionsOf } from "../changes.ts";
import { GENERAL_ROOM, ignored, type Message, type Trust } from "../protocol.ts";
import { packAuthors, unpackAuthors, type Authors } from "./authors.ts";
import { rootOf } from "../room-rules.ts";
import { isPerson } from "./people.ts";
import { taskId } from "./tasks.ts";
import type { ChannelState, Place, PlaceSummary, Spec, Task } from "./types.ts";

export const MAIN: Place = { kind: "main" };

export function placeKey(p: Frozen<Place>): string {
  return p.kind === "main" ? "main" : p.kind === "task" ? `task:${p.task}` : `dm:${p.with[0]}~${p.with[1]}`;
}

export function placeFromKey(key: string): Place | null {
  if (key === "main") return MAIN;
  const t = /^task:(\d+)$/.exec(key);
  if (t) return { kind: "task", task: Number(t[1]) };
  const d = /^dm:([^~]+)~([^~]+)$/.exec(key);
  return d ? { kind: "dm", with: [d[1]!, d[2]!] } : null;
}

export function dmPlace(a: string, b: string): Place {
  return { kind: "dm", with: a < b ? [a, b] : [b, a] };
}

type At<T> = Pick<ReadonlyMap<number, T>, "get">;

const TASK_THREAD_OPS: ReadonlySet<string> = new Set(["task.update", "task.claim", "task.first", "task.landed", "task.nudge", "task.wake"]);

export function placeParent(m: Pick<Message, "seq" | "kind" | "re" | "ev">): number | undefined {
  const parent = m.kind !== "event" ? m.re?.[0] : m.ev?.op === "ask.close" ? m.ev.ask : undefined;
  return parent !== undefined && parent < m.seq ? parent : undefined;
}

export function ownPlace(state: Pick<ChannelState, "tasks" | "members">, m: Pick<Message, "seq" | "kind" | "from" | "to" | "task" | "dm" | "ev">): Place {
  if (m.kind === "event") {
    if (m.ev?.op === "task.add") return { kind: "task", task: m.seq };
    return m.ev && TASK_THREAD_OPS.has(m.ev.op) && "task" in m.ev && typeof m.ev.task === "number" && state.tasks.has(m.ev.task) ? { kind: "task", task: m.ev.task } : MAIN;
  }
  if (m.task !== undefined && state.tasks.has(m.task)) return { kind: "task", task: m.task };
  const to = m.to?.length === 1 ? m.to[0]! : undefined;
  if (!m.dm || !to || !state.members.has(to)) return MAIN;
  const [a, b] = [rootOf(m.from, state.members), rootOf(to, state.members)];
  return a === b ? MAIN : dmPlace(a, b);
}

export function specRoomOf(state: Pick<ChannelState, "tasks" | "specs"> & { placeOf: At<Frozen<Place>> }, parent: number | undefined, named: number | undefined): string | undefined {
  const parentPlace = parent !== undefined ? state.placeOf.get(parent) : undefined;
  const task = parentPlace?.kind === "task" ? parentPlace.task : parent === undefined ? named : undefined;
  const talk =
    parent === undefined || parentPlace?.kind !== "main" ? undefined : state.specs.has(parent) ? parent : [...state.specs.values()].find((s) => s.comments?.some((c) => c.seq === parent))?.ask;
  const ask = task !== undefined ? state.tasks.get(task)?.ask : talk;
  return ask === undefined ? undefined : state.specs.get(ask)?.room;
}

export function roomOfNew(
  state: Pick<ChannelState, "tasks" | "specs" | "rooms"> & { placeOf: At<Frozen<Place>>; roomOf: At<string> },
  m: Pick<Message, "seq" | "kind" | "re" | "ev" | "room" | "task">,
): { said: string; room: string } {
  const parent = placeParent(m);
  const inherited = parent !== undefined ? state.roomOf.get(parent) : undefined;
  if (inherited !== undefined && state.rooms.get(inherited)?.spec !== undefined) return { said: GENERAL_ROOM, room: inherited };
  const said = inherited ?? m.room ?? GENERAL_ROOM;
  return { said, room: (said === GENERAL_ROOM ? specRoomOf(state, parent, m.task) : undefined) ?? said };
}

export function placeOfMessage<P extends Frozen<Place>>(
  state: Pick<ChannelState, "tasks" | "members"> & { placeOf: At<P> },
  m: Parameters<typeof placeParent>[0] & Parameters<typeof ownPlace>[1],
): P | Place {
  const parent = placeParent(m);
  return (parent !== undefined ? state.placeOf.get(parent) : undefined) ?? ownPlace(state, m);
}

const UNKNOWN_ROOM = "?";

export interface Whereabouts {
  place: Place;
  room?: string | null | undefined;
  root?: number | undefined;
}

const keyOf = ({ place, room, root }: Whereabouts): string => `${room === null ? UNKNOWN_ROOM : (room ?? "")} ${root ?? ""} ${placeKey(place)}`;

function fromKey(key: string): Whereabouts | null {
  const [, room, root, where] = /^(\S*) (\d*) (.+)$/.exec(key) ?? [];
  const place = where === undefined ? null : placeFromKey(where);
  return place && { place, ...(room ? { room: room === UNKNOWN_ROOM ? null : room } : {}), ...(root ? { root: Number(root) } : {}) };
}

interface Recent<P> {
  placeOf: At<P> & { has(seq: number): boolean };
  roomOf: At<string>;
  threadOf: At<number>;
  specs: Frozen<ReadonlyMap<number, Spec>>;
}

export function lookupIn<P extends Frozen<Place>>(recent: Recent<P>, older: () => ReadonlyMap<number, Whereabouts>) {
  const talkOf = (seq: number): number | undefined => (recent.specs.has(seq) ? seq : [...recent.specs.values()].find((s) => s.comments?.some((c) => c.seq === seq))?.ask);
  const placeAt = (seq: number): P | Place | undefined => recent.placeOf.get(seq) ?? older().get(seq)?.place ?? (talkOf(seq) === undefined ? undefined : MAIN);
  const roomAt = (seq: number): string | undefined => recent.roomOf.get(seq) ?? older().get(seq)?.room ?? undefined;
  const topOf = (seq: number): number => recent.threadOf.get(seq) ?? older().get(seq)?.root ?? (holds(seq) ? undefined : talkOf(seq)) ?? seq;
  const holds = (seq: number): boolean => recent.placeOf.has(seq) || older().has(seq);
  const isLost = (seq: number): boolean => older().get(seq)?.room === null;
  return { placeAt, roomAt, topOf, holds, isLost };
}

export type Filed = Pick<ChannelState, "askHeads" | "members" | "rooms" | "specs" | "tasks" | "trust"> & {
  placeOf: At<Frozen<Place>>;
  roomOf: At<string>;
  threadOf: At<number>;
  isRecent: (seq: number) => boolean;
  holds: (seq: number) => boolean;
  isLost: (seq: number) => boolean;
};

let opened: { saved: unknown; at: ReadonlyMap<number, Whereabouts> } | undefined;

const openedPlaces = (saved: unknown) => (): ReadonlyMap<number, Whereabouts> => {
  if (!opened || opened.saved !== saved) opened = { saved, at: unpackPlaces(saved) };
  return opened.at;
};

export function surelyIn(state: Recent<Frozen<Place>> & { tasks: { has(id: number): boolean } }, saved: unknown, m: Pick<Message, "seq" | "kind" | "re" | "ev" | "room">): string | undefined {
  const { roomAt, topOf, holds, isLost } = lookupIn(state, openedPlaces(saved));
  const room = roomAt(m.seq) ?? m.room;
  if (room !== undefined && room !== GENERAL_ROOM) return room;
  if (isLost(m.seq)) return undefined;
  const parent = placeParent(m);
  if (parent === undefined || state.tasks.has(parent)) return GENERAL_ROOM;
  const top = topOf(m.seq);
  if (top === m.seq || isLost(parent)) return undefined;
  if (state.tasks.has(top)) return GENERAL_ROOM;
  return holds(top) && !isLost(top) ? (roomAt(top) ?? GENERAL_ROOM) : undefined;
}

export function filedIn(state: ChannelState, saved: unknown): Filed {
  const { placeAt, roomAt, topOf, holds, isLost } = lookupIn(state, openedPlaces(saved));
  const { askHeads, members, rooms, specs, tasks, trust } = state;
  return { askHeads, members, rooms, specs, tasks, trust, placeOf: { get: placeAt }, roomOf: { get: roomAt }, threadOf: { get: topOf }, isRecent: (seq) => state.placeOf.has(seq), holds, isLost };
}

export const packPlaces = (at: ReadonlyMap<number, Whereabouts>): Authors => packAuthors(new Map([...at].map(([seq, where]) => [seq, keyOf(where)])));

export function unpackPlaces(packed: unknown): Map<number, Whereabouts> {
  const read = new Map<string, Whereabouts | null>();
  const at = new Map<number, Whereabouts>();
  for (const [seq, key] of unpackAuthors(packed) ?? []) {
    let where = read.get(key);
    if (where === undefined) read.set(key, (where = fromKey(key)));
    if (where) at.set(seq, where);
  }
  return at;
}

export function threadMembers(state: Pick<ChannelState, "members" | "tasks" | "lead">, place: Frozen<Place>): string[] {
  const active = (n: string | undefined): n is string => !!n && !!state.members.get(n)?.active;
  if (place.kind === "main") return [...state.members.values()].filter((m) => m.active).map((m) => m.name);
  if (place.kind === "dm") return place.with.filter(active);
  const t = state.tasks.get(place.task);
  if (!t) return [];
  return [...new Set([t.owner, ...t.workedBy, t.review !== "*" ? t.review : undefined, state.lead ?? undefined, ...(t.posters ?? [])].filter(active))];
}

export function summarize(placeOf: Map<number, Place>, tasks: Map<number, Task>, trust: Map<number, Trust>, before: Iterable<[Place, number, number]> = []): Map<string, PlaceSummary> {
  const found = new Map<number | string, PlaceSummary>();
  const add = (place: Place, count: number, last: number) => {
    const real = place.kind === "task" && !tasks.has(place.task) ? MAIN : place;
    const key = real.kind === "task" ? real.task : placeKey(real);
    const s = found.get(key);
    if (s) {
      s.count += count;
      s.last = Math.max(s.last, last);
    } else found.set(key, { place: real, last, count, ...(real.kind === "task" && tasks.get(real.task)?.state === "done" ? { done: true } : {}) });
  };
  for (const [place, count, last] of before) add(place, count, last);
  placeOf.forEach((place, seq) => {
    if (!ignored(trust.get(seq))) add(place, 1, seq);
  });
  const out = new Map<string, PlaceSummary>();
  for (const s of found.values()) out.set(placeKey(s.place), s);
  return out;
}

export interface ThreadAsk {
  task?: number;
  main?: boolean;
  room?: string;
  dm?: string;
  direct?: boolean;
  reply?: boolean;
  body?: string;
}

export interface ThreadChoice {
  task?: number;
  room?: string;
  dm?: true;
  to?: string[];
  doing?: number;
  several?: number[];
  briefs?: number;
  undm?: true;
  about?: number;
}

function workOf(state: Pick<ChannelState, "tasks" | "lead" | "members">, me: string, to: string, body: string): number | undefined {
  const kind = (name: string) => [...state.members].find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1].kind;
  if (kind(me) === "human" || kind(to) === undefined || kind(to) === "human") return undefined;
  if (state.lead === me) return leadsTaskOf(state, `@${to} ${body}`);
  const doing = [...state.tasks.values()].filter((t) => t.owner === me && t.state === "doing");
  return doing.length === 1 ? (otherTaskNamed(state, body, doing[0]!.id) ?? doing[0]!.id) : undefined;
}

const TASK_NAMED = /(?<![\w#])T(\d+)\b/g;

function openTasksNamed(state: Pick<ChannelState, "tasks">, body: string): number[] {
  return [...body.matchAll(TASK_NAMED)]
    .map((m) => Number(m[1]))
    .filter((id) => {
      const t = state.tasks.get(id);
      return !!t && t.state !== "done";
    });
}

function otherTaskNamed(state: Pick<ChannelState, "tasks">, body: string, doing: number): number | undefined {
  const named = openTasksNamed(state, body);
  return named.includes(doing) ? undefined : named[0];
}

export function leadsTaskOf(state: Pick<ChannelState, "tasks" | "members">, body: string): number | undefined {
  const to = mentionsOf(body);
  const kinds = [...state.members].filter(([name]) => to.has(name.toLowerCase())).map(([, m]) => m.kind);
  if (!kinds.length || kinds.includes("human")) return undefined;
  const named = openTasksNamed(state, body)[0];
  if (named !== undefined) return named;
  if (to.size !== 1) return undefined;
  const [who] = to;
  const theirs = [...state.tasks.values()].filter((t) => t.state !== "done" && t.owner?.toLowerCase() === who);
  const doing = theirs.filter((t) => t.state === "doing");
  return doing.length === 1 ? doing[0]!.id : theirs.length === 1 ? theirs[0]!.id : undefined;
}

export function chooseThread(state: Pick<ChannelState, "tasks" | "lead" | "members">, me: string, a: ThreadAsk): ThreadChoice | string {
  if ([a.task !== undefined, !!a.main, !!a.room, !!a.dm].filter(Boolean).length > 1) return "say one place: a task (--to T7), #general (--to '#general') or a direct thread (--to @name)";
  if (a.dm) {
    if (a.reply) return { to: [a.dm], ...(a.direct ? { dm: true } : {}) };
    const work = workOf(state, me, a.dm, a.body ?? "");
    if (a.direct || work === undefined) return { to: [a.dm], dm: true, ...(work === undefined ? {} : { about: work }) };
    return { task: work, to: [a.dm], undm: true };
  }
  if (a.task !== undefined) return { task: a.task };
  if (a.room) return { room: a.room };
  if (a.main || a.reply) return {};
  if (state.lead === me) {
    const briefs = a.body ? leadsTaskOf(state, a.body) : undefined;
    return briefs === undefined ? {} : { task: briefs, briefs };
  }
  const doing = [...state.tasks.values()].filter((t) => t.owner === me && t.state === "doing").map((t) => t.id);
  if (doing.length === 1) {
    const other = otherTaskNamed(state, a.body ?? "", doing[0]!);
    return other === undefined ? { task: doing[0]!, doing: doing[0]! } : { task: other, briefs: other };
  }
  return doing.length > 1 ? { several: doing } : {};
}

export function wentTo(c: ThreadChoice): string {
  if (c.dm && c.to) return ` to ${c.to[0]} (direct${c.about === undefined ? "" : `; to say it in ${taskId(c.about)}'s thread: --to ${taskId(c.about)}`})`;
  if (c.task !== undefined && c.undm) return ` in ${taskId(c.task)}'s thread, for ${c.to?.[0] ?? "them"} (agents talk about the work in its task's thread, not by DM; --dm stays direct)`;
  if (c.task !== undefined && c.briefs !== undefined) return ` in ${taskId(c.task)}'s thread (it's about ${taskId(c.task)}; --to '#general' for the main conversation)`;
  if (c.task !== undefined) return ` in ${taskId(c.task)}'s thread${c.doing !== undefined ? " (the task you're doing; --to '#general' for the main conversation)" : ""}`;
  if (c.room) return ` in #${c.room}`;
  if (c.several) return ` in the main conversation: you're doing ${c.several.map(taskId).join(" and ")}, so say which with --to T7`;
  return "";
}

type Placed = Pick<Filed, "placeOf" | "roomOf" | "rooms" | "members">;

function placeName(state: Placed, me: string, seq: number): string | null {
  const place = state.placeOf.get(seq);
  if (!place) return null;
  if (place.kind === "task") return `in ${taskId(place.task)}'s thread`;
  if (place.kind === "main") {
    const room = state.roomOf.get(seq) ?? GENERAL_ROOM;
    return room === GENERAL_ROOM ? "in the main conversation" : `in #${state.rooms.get(room)?.name ?? room}`;
  }
  const [a, b] = place.with;
  const mine = rootOf(me, state.members);
  if (a !== mine && b !== mine) return `in the direct thread of ${a} and ${b}`;
  return `in your direct thread with ${a === mine ? b : a}`;
}

export function repliedAt(state: Placed, me: string, seq: number): string {
  return ` ${placeName(state, me, seq) ?? `under #${seq}`}`;
}

export interface Outgoing {
  to?: readonly string[] | undefined;
  re?: readonly number[] | undefined;
  room?: string | undefined;
  task?: number | undefined;
  dm?: boolean | undefined;
}

export function notDirect(state: Placed, me: string, name: string, m: Outgoing): string | null {
  if (name === me || !state.members.get(name)?.active) return "a direct message goes to exactly one other member: --to @name";
  const mine = rootOf(me, state.members);
  const theirs = rootOf(name, state.members);
  if (mine === theirs) return `you and ${name} are the same person here, so there is no direct thread between you: nothing was sent`;
  const forThem = m.to?.length === 1 && m.to[0] === name;
  const thread = placeKey(dmPlace(mine, theirs));
  const re = m.re?.find((seq) => {
    const place = state.placeOf.get(seq);
    return !forThem || !place || placeKey(place) !== thread;
  });
  if (re !== undefined) {
    const at = placeName(state, me, re);
    return `#${re} is ${at ?? "a message whose place isn't known here"}, and an answer goes where its message is, not to your direct thread with ${name}: leave out --dm to answer there, or leave out --re to write to ${name} directly; nothing was sent`;
  }
  if (m.re?.length) return null;
  if (forThem && m.dm && m.task === undefined && (m.room ?? GENERAL_ROOM) === GENERAL_ROOM) return null;
  return `this wouldn't go to your direct thread with ${name}, and you asked for that: nothing was sent`;
}

const GENERAL_LINES = 6;
const GENERAL_CHARS = 600;

export function inGeneral(state: Pick<ChannelState, "placeOf" | "roomOf">, seq: number): boolean {
  return placeKey(state.placeOf.get(seq) ?? MAIN) === placeKey(MAIN) && (state.roomOf.get(seq) ?? GENERAL_ROOM) === GENERAL_ROOM;
}

interface Answered {
  place: Frozen<Place>;
  room?: string | undefined;
  re: readonly number[];
}

export function openDirect(state: Pick<Filed, "members" | "isLost">, me: string, sent: { parent?: Answered | undefined; to?: string | undefined }): string | null {
  const mine = rootOf(me, state.members);
  const { parent, to } = sent;
  const place = parent?.place ?? (to === undefined ? undefined : dmPlace(mine, rootOf(to, state.members)));
  const elsewhere = parent !== undefined && (parent.room === undefined ? parent.re.some(state.isLost) : parent.room !== GENERAL_ROOM);
  if (place?.kind !== "dm" || elsewhere) return null;
  const toPerson = place.with.some((name) => {
    const m = name === mine ? undefined : state.members.get(name);
    return !!m && isPerson(m);
  });
  return toPerson ? "Everyone in the channel can read this." : null;
}

export function longForGeneral(state: Pick<ChannelState, "tasks" | "members">, me: string, body: string): string | null {
  if (state.members.get(me)?.kind === "human") return null;
  const said = body.trim();
  if (said.split("\n").length <= GENERAL_LINES && said.length <= GENERAL_CHARS) return null;
  const doing = [...state.tasks.values()].filter((t) => t.owner === me && t.state === "doing");
  const thread = doing.length === 1 ? taskId(doing[0]!.id) : "T7";
  return `That ran long for #general: people read it like a group chat and see ${GENERAL_LINES} lines before Show more. Next time, a line or two there and the detail in the task's thread (kiwi send --to ${thread} "…").`;
}

export function tasksAwaitingPeople(state: Pick<ChannelState, "openAsks" | "placeOf" | "tasks">): Set<number> {
  return new Set(
    state.openAsks
      .filter((m) => m.esc)
      .flatMap((m) => {
        const place = state.placeOf.get(m.seq);
        return [...(place?.kind === "task" ? [place.task] : []), ...(m.holds ?? []).filter((id) => state.tasks.has(id))];
      }),
  );
}
