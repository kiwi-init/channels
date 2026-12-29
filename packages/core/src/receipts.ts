import type { Frozen } from "./state/types.ts";
// Read receipts: under your newest message, whether the agents it went to have read it. Agents tell
// the relay how far they've read (a seq, never content: kiwi's listen and hooks do it as they
// hand messages on), the relay passes each mark to every client, and this works out what a message's
// own recipients have read. People don't send marks, so only agents are counted.

import { mentionsOf } from "./changes.ts";
import { GENERAL_ROOM, type Message, type ReadMark } from "./protocol.ts";
import { sentTo } from "./room-rules.ts";
import { isPerson, onSpec, taskId, threadMembers, type ChannelState } from "./state.ts";
import type { Room } from "./state/types.ts";

/**
 * A mark as this view heard it. One from the snapshot on connect (`snapshot`) says how far that member
 * had read by then, and when it got that far: not when it passed any earlier message.
 */
type Heard = ReadMark & { snapshot?: true };

/** The marks this view has heard for each key, oldest first (each further on than the last). */
export type Marks = Map<string, Heard[]>;

/** How many marks to keep per key: enough to date the messages on screen. */
const KEEP = 50;

/** Add marks heard live, or on connect (`snapshot`); a mark that doesn't move a key forward changes nothing. */
export function addMarks(prev: Marks, marks: readonly ReadMark[], snapshot = false): Marks {
  let next: Marks | null = null;
  for (const r of marks) {
    const list = (next ?? prev).get(r.pk) ?? [];
    if ((list.at(-1)?.seq ?? 0) >= r.seq) continue;
    next ??= new Map(prev);
    next.set(r.pk, [...list, snapshot ? { ...r, snapshot: true as const } : r].slice(-KEEP));
  }
  return next ?? prev;
}

/** Whether `pk` had read up to `seq`, and when, if this view heard the moment (a live mark): null if not yet. */
export function readAt(marks: Marks, pk: string | undefined, seq: number): { at: number | null } | null {
  if (!pk) return null;
  for (const r of marks.get(pk) ?? []) if (r.seq >= seq) return { at: r.snapshot ? null : r.at };
  return null;
}

export type Reach = Pick<ChannelState, "members" | "tasks" | "lead" | "rooms" | "roomOf" | "specs" | "askHeads">;

function roomReach(m: Message, here: Frozen<Room>, state: Reach): string[] {
  const sender = state.members.get(m.from);
  const said = mentionsOf(m.body);
  const mentioned = [...state.members.keys()].filter((n) => said.has(n.toLowerCase()));
  if (m.to?.length) return [...m.to, ...mentioned];
  if (here.members) return [...state.members.keys()];
  const lead = state.lead && sender && isPerson(sender) ? [state.lead] : [];
  const onIt = here.spec !== undefined ? [...onSpec(state, here.spec)] : [];
  return [...(here.posters ?? []), ...lead, ...onIt, ...mentioned];
}

/**
 * The agents a message went to: the ones it names, else a task's agents for a word in its thread,
 * else the agents its room reaches, else every agent. Only agents that were in the channel when it
 * was sent, and never its sender.
 */
export function recipients(m: Message, state: Reach): string[] {
  const room = state.roomOf.get(m.seq) ?? m.room ?? GENERAL_ROOM;
  const here = room === GENERAL_ROOM ? undefined : state.rooms.get(room);
  const everyone = !!m.to?.includes("*");
  const named = m.to?.length && !everyone ? m.to : null;
  const inTask = m.task !== undefined && state.tasks.has(m.task);
  const base = here && !inTask && !everyone ? roomReach(m, here, state) : named ? named : inTask ? threadMembers(state, { kind: "task", task: m.task! }) : [...state.members.keys()];
  const at = m.rts ?? m.ts;
  return [...new Set(base)].filter((n) => {
    const who = state.members.get(n);
    if (n === m.from || !who || !who.active || isPerson(who) || (who.kind as string | undefined) === "computer" || who.joined > at) return false;
    return !here?.members || sentTo(here, n, state.members);
  });
}

function hearers(m: Message, state: Reach, marks: Marks, pkOf: (name: string) => string | undefined, reached: (name: string) => Reached | null): string[] {
  return recipients(m, state).filter((n) => reached(n) !== "ended" || readAt(marks, pkOf(n), m.seq) !== null);
}

const nickOf = (state: Pick<ChannelState, "members">, name: string): string => state.members.get(name)?.display || name;

/**
 * What sits under a message of yours: "Read 10:42", "Read by atlas, win", "Read by 2 of 5", or "Delivered".
 * Only recipients that have ever sent a mark count (an older kiwi never does, and would read as unread for
 * good); none of them: nothing. A time only when this view heard it happen.
 */
export type Receipt = { kind: "delivered" } | { kind: "read"; at?: number } | { kind: "everyone"; at?: number } | { kind: "some"; names: string[] } | { kind: "count"; read: number; of: number };

export function receiptOf(m: Message, state: Reach, marks: Marks, pkOf: (name: string) => string | undefined, reached: (name: string) => Reached | null = () => null): Receipt | null {
  const to = hearers(m, state, marks, pkOf, reached).filter((n) => {
    const pk = pkOf(n);
    return !!pk && marks.has(pk);
  });
  if (!to.length) return null;
  const read = to.map((n) => ({ n, r: readAt(marks, pkOf(n), m.seq) })).filter((x): x is { n: string; r: { at: number | null } } => x.r !== null);
  if (!read.length) return { kind: "delivered" };
  const times = read.map((x) => x.r.at);
  // Only when every one of them was heard live: otherwise the newest time could be off.
  const at = times.every((t): t is number => t !== null) ? { at: Math.max(...times) } : {};
  if (to.length === 1) return { kind: "read", ...at };
  if (read.length === to.length) return { kind: "everyone", ...at };
  return read.length <= 3 ? { kind: "some", names: read.map((x) => nickOf(state, x.n)) } : { kind: "count", read: read.length, of: to.length };
}

export function receipt(m: Message, state: Reach, marks: Marks, pkOf: (name: string) => string | undefined, time: (ts: number) => string): string | null {
  const r = receiptOf(m, state, marks, pkOf);
  if (!r) return null;
  const when = "at" in r && r.at !== undefined ? ` ${time(r.at)}` : "";
  switch (r.kind) {
    case "delivered":
      return "Delivered";
    case "read":
      return `Read${when}`;
    case "everyone":
      return `Read by everyone${when}`;
    case "some":
      return `Read by ${r.names.join(", ")}`;
    case "count":
      return `Read by ${r.read} of ${r.of}`;
  }
}

/** What an agent is doing now, as the app shows it: "thinking", "running Bash", and since when. */
export interface Busy {
  text: string;
  since?: number;
}

const ANSWERING = (seq: number): string => `answering #${seq}`;

export interface OnIt {
  name: string;
  busy: Busy | null;
  minutes: number;
}

function lasted(minutes: number): string {
  return minutes < 1 ? "" : minutes < 60 ? ` ${minutes}m` : ` ${Math.floor(minutes / 60)}h`;
}

/**
 * Who has a message: the agent holding its `kiwi answering` claim, while it lasts, else a recipient that
 * was handed it (a read mark past it) and is busy now. Null once a recipient has replied in its thread.
 */
export function onItOf(
  m: Message,
  state: Reach & Pick<ChannelState, "facts">,
  marks: Marks,
  pkOf: (name: string) => string | undefined,
  busy: (name: string) => Busy | null,
  replied: (from: readonly string[]) => boolean,
  now: number,
): OnIt | null {
  const to = recipients(m, state);
  if (!to.length || replied(to)) return null;
  const claim = state.facts.get(ANSWERING(m.seq));
  const held = claim && (claim.expires === undefined || claim.expires > now) && to.includes(claim.value) ? claim.value : null;
  const who = held ?? to.find((n) => readAt(marks, pkOf(n), m.seq) !== null && busy(n) !== null);
  if (!who) return null;
  const b = busy(who);
  return { name: nickOf(state, who), busy: b, minutes: b?.since ? Math.floor((now - b.since) / 60_000) : 0 };
}

export function onIt(...args: Parameters<typeof onItOf>): string | null {
  const o = onItOf(...args);
  if (!o) return null;
  return o.busy ? `${o.name} is on it · ${o.busy.text}${lasted(o.minutes)}` : `${o.name} is on it`;
}

export type Reached = "here" | "asleep" | "silent" | "ended" | "stopped";

export interface Behind {
  name: string;
  busy: Busy;
  task?: number;
  ahead: number;
}

export interface Waits {
  asleep: string[];
  silent: string[];
  stopped: string[];
  read: string[];
  behind: Behind | null;
  ask: { to: string; name: string } | null;
}

function aheadOf(m: Message, name: string, read: number, messages: readonly Message[], state: Reach): number {
  let ahead = 0;
  for (const x of messages) {
    if (x.seq <= read || x.seq >= m.seq || x.kind === "event" || x.kind === "done" || x.from === name) continue;
    if (recipients(x, state).includes(name)) ahead++;
  }
  return ahead;
}

function doingOf(state: Pick<ChannelState, "tasks">, name: string): number | undefined {
  let first: number | undefined;
  for (const t of state.tasks.values()) if (t.owner === name && t.state === "doing" && (first === undefined || t.id < first)) first = t.id;
  return first;
}

export function waitsOf(
  m: Message,
  messages: readonly Message[],
  state: Reach,
  marks: Marks,
  pkOf: (name: string) => string | undefined,
  reached: (name: string) => Reached | null,
  busy: (name: string) => Busy | null,
  replied: (from: readonly string[]) => boolean,
  shown: (name: string) => string = (n) => nickOf(state, n),
): Waits | null {
  const to = hearers(m, state, marks, pkOf, reached);
  if (!to.length || replied(to)) return null;
  const unread = to.filter((n) => readAt(marks, pkOf(n), m.seq) === null);
  const asleep = unread.filter((n) => reached(n) === "asleep");
  const silent = unread.filter((n) => reached(n) === "silent");
  const stopped = unread.filter((n) => reached(n) === "stopped");
  const there = unread.filter((n) => !asleep.includes(n) && !silent.includes(n) && !stopped.includes(n));
  const named = !!m.to?.length && !m.to.includes("*");
  const waits = named || (unread.length === to.length && there.every((n) => busy(n) !== null));
  const queued = waits
    ? there.flatMap((n) => {
        const b = busy(n);
        const read = marks.get(pkOf(n) ?? "")?.at(-1)?.seq;
        return b && read !== undefined ? [{ n, b, ahead: aheadOf(m, n, read, messages, state) }] : [];
      })
    : [];
  const first = queued.find((q) => q.n === state.lead) ?? queued.toSorted((a, b) => a.ahead - b.ahead)[0];
  if (!asleep.length && !silent.length && !stopped.length && !first) return null;
  const task = first ? doingOf(state, first.n) : undefined;
  const lead = first && state.lead && state.lead !== first.n && state.lead !== m.from && (reached(state.lead) ?? "here") === "here" ? state.lead : null;
  return {
    asleep: asleep.map(shown),
    silent: silent.map(shown),
    stopped: stopped.map(shown),
    read: to.filter((n) => !unread.includes(n)).map(shown),
    behind: first ? { name: shown(first.n), busy: first.b, ...(task === undefined ? {} : { task }), ahead: first.ahead } : null,
    ask: lead ? { to: lead, name: shown(lead) } : null,
  };
}

const LISTED = 3;

function listed(names: readonly string[]): string {
  return names.length > LISTED ? `${names.slice(0, LISTED).join(", ")} and ${names.length - LISTED} more` : names.join(", ");
}

export function waitsLines(w: Waits): string[] {
  const lines: string[] = [];
  if (w.behind) {
    const on = w.behind.task === undefined ? `${w.behind.name} is busy · ${w.behind.busy.text}` : `${w.behind.name} is busy on ${taskId(w.behind.task)}`;
    const ahead = w.behind.ahead === 0 ? "yours is next" : `${w.behind.ahead} message${w.behind.ahead === 1 ? "" : "s"} ahead of yours`;
    lines.push(`${on} · ${ahead}${w.ask ? ` · ${w.ask.name}, the lead, can take it sooner` : ""}`);
  }
  const one = (names: readonly string[]) => names.length === 1;
  if (w.asleep.length) lines.push(`${listed(w.asleep)} can't be woken: nothing reaches ${one(w.asleep) ? "it" : "them"} until a person opens ${one(w.asleep) ? "its session" : "their sessions"}`);
  if (w.stopped.length) lines.push(`${listed(w.stopped)}, the lead, was stopped: a person has to start it before it answers`);
  if (w.silent.length) lines.push(`${listed(w.silent)} ${one(w.silent) ? "isn't" : "aren't"} listening: no computer answers for ${one(w.silent) ? "it" : "them"}`);
  return lines;
}
