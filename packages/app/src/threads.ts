// Where each message sits (the channel's main conversation, a task's thread, or a direct thread)
// is folded by src/state.ts for every client (placeOf, places). This adds what only the web needs:
// what a message sent from a place carries, and which messages this browser has seen where.

import { useSyncExternalStore } from "react";

import type { SendOptions } from "@kiwi/core/client.ts";
import { chooseThread, MAIN, placeKey, type ChannelState, type Place } from "@kiwi/core/state.ts";
import { dropWrite, writeLater } from "@kiwi/channel/write-behind.ts";

export { MAIN, dmPlace, placeFromKey, placeKey, type Place } from "@kiwi/core/state.ts";

/**
 * What a message sent from a place carries so it lands there, chosen the way every client chooses it
 * (state.ts chooseThread): a task's thread, the direct thread with the other one, or main.
 */
export function sendFrom(state: Pick<ChannelState, "tasks" | "lead" | "members">, place: Place, me: string): Pick<SendOptions, "to" | "task" | "dm"> {
  const asked = place.kind === "task" ? { task: place.task } : place.kind === "dm" ? { dm: place.with[0] === me ? place.with[1] : place.with[0] } : { main: true };
  const c = chooseThread(state, me, asked);
  if (typeof c === "string") return {};
  return { ...(c.task !== undefined ? { task: c.task } : {}), ...(c.to ? { to: c.to } : {}), ...(c.dm ? { dm: true } : {}) };
}

// ---------- what's been read where ----------
//
// Per channel, the newest message this browser has seen in each place, kept in localStorage (best
// effort) and shared with every view through a tiny store, so marking a place read is an update to
// the outside world, not a render.

const seenKey = (room: string) => `mc.places-seen.${room}`;
const SEEN_KEEP = 500;
const MAIN_KEY = placeKey(MAIN);
const seenCache = new Map<string, Record<string, number>>();
const seenListeners = new Set<() => void>();

function loadSeen(room: string): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(seenKey(room)) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** What this browser has seen where in a channel (the same object until it changes). */
export function seenIn(room: string): Record<string, number> {
  let v = seenCache.get(room);
  if (!v) seenCache.set(room, (v = loadSeen(room)));
  return v;
}

/** Raise what's been seen in some places of a channel; never lowers anything. */
export function markSeenIn(room: string, updates: Record<string, number>): void {
  const was = seenIn(room);
  if (Object.entries(updates).every(([k, v]) => (was[k] ?? 0) >= v)) return;
  const next = { ...was };
  for (const [k, v] of Object.entries(updates)) next[k] = Math.max(next[k] ?? 0, v);
  const all = Object.entries(next);
  for (const entries of [all.filter(([k]) => !ofAsides(k) && !ofShown(k)), all.filter(([k]) => ofAsides(k)), all.filter(([k]) => ofShown(k))])
    if (entries.length > SEEN_KEEP)
      for (const [k] of entries
        .filter(([k]) => k !== READ_FLOOR && k !== MAIN_KEY)
        .sort((a, b) => a[1] - b[1])
        .slice(0, entries.length - SEEN_KEEP))
        delete next[k];
  seenCache.set(room, next);
  writeLater(seenKey(room), JSON.stringify(next));
  for (const l of seenListeners) l();
}

const sentKey = (room: string) => `mc.places-sent.${room}`;
const sentCache = new Map<string, string>();

function printOf(marks: Readonly<Record<string, number>>): string {
  const text = JSON.stringify(marks);
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum = (Math.imul(sum, 31) + text.charCodeAt(i)) | 0;
  return `${text.length}:${sum}`;
}

export function isSent(room: string, marks: Readonly<Record<string, number>>): boolean {
  if (!Object.keys(marks).length) return true;
  let sent = sentCache.get(room);
  try {
    sent ??= localStorage.getItem(sentKey(room)) ?? undefined;
  } catch {
    // Without storage, what was sent is known until the page reloads.
  }
  return sent === printOf(marks);
}

export function noteSent(room: string, marks: Readonly<Record<string, number>>): void {
  const print = printOf(marks);
  sentCache.set(room, print);
  try {
    localStorage.setItem(sentKey(room), print);
  } catch {
    // Not kept: after a restart these marks are sent once more.
  }
}

export const READ_FLOOR = "floor";
export const asideKey = (agent: string): string => `aside:${agent}`;
const ofAsides = (key: string): boolean => key.startsWith(asideKey(""));
export const asideOfKey = (key: string): string | undefined => (ofAsides(key) ? key.slice(asideKey("").length) : undefined);

export interface ShownPart {
  from: number;
  upTo: number;
}

const PART_LENGTHS = 2 ** 22;
export const shownKey = (agent: string): string => `shown:${agent}`;
const ofShown = (key: string): boolean => key.startsWith(shownKey(""));
export const shownMark = ({ from, upTo }: ShownPart): number => upTo * PART_LENGTHS + Math.min(upTo - from, PART_LENGTHS - 1);

export function shownPart(seen: Readonly<Record<string, number>>, agent: string): ShownPart | undefined {
  const mark = seen[shownKey(agent)];
  if (!mark) return undefined;
  const upTo = Math.floor(mark / PART_LENGTHS);
  return { from: upTo - (mark % PART_LENGTHS), upTo };
}

export const seenAt = (seen: Readonly<Record<string, number>>, key: string, unseen = 0): number => Math.max(seen[key] ?? unseen, seen[READ_FLOOR] ?? 0);

const roomsFromKey = (room: string) => `mc.rooms-from.${room}`;
const roomsFromCache = new Map<string, number>();

export function roomsFrom(room: string): number {
  const known = roomsFromCache.get(room);
  if (known !== undefined) return known;
  let from = seenIn(room).main ?? 0;
  try {
    const kept = localStorage.getItem(roomsFromKey(room));
    if (kept !== null && Number.isSafeInteger(Number(kept))) from = Number(kept);
    else localStorage.setItem(roomsFromKey(room), String(from));
  } catch {
    // Without storage, the main mark stands in for every room until the page reloads.
  }
  roomsFromCache.set(room, from);
  return from;
}

export function forgetSeen(room: string): void {
  seenCache.delete(room);
  roomsFromCache.delete(room);
  sentCache.delete(room);
  dropWrite(seenKey(room));
  try {
    localStorage.removeItem(seenKey(room));
    localStorage.removeItem(roomsFromKey(room));
    localStorage.removeItem(sentKey(room));
  } catch {
    // Without storage there is nothing on the disk to forget.
  }
  for (const l of seenListeners) l();
}

export function useSeen(room: string): Record<string, number> {
  return useSyncExternalStore(
    (l) => (seenListeners.add(l), () => void seenListeners.delete(l)),
    () => seenIn(room),
  );
}
