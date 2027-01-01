// Where each message sits (the channel's main conversation, a task's thread, or a direct thread)
// is folded by src/state.ts for every client (placeOf, places). This adds what only the web needs:
// what a message sent from a place carries, and which messages this browser has seen where.

import { useSyncExternalStore } from "react";

import type { SendOptions } from "@kiwi/core/client.ts";
import { chooseThread, MAIN, placeKey, type ChannelState, type Place } from "@kiwi/core/state.ts";
import type { Reader } from "@kiwi/channel/reader.ts";
import { dropWrite, writeLater } from "@kiwi/channel/write-behind.ts";

import { READ_FLOOR } from "./read-floor.ts";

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
// Per channel and account, the newest message this browser has seen in each place, kept in localStorage (best
// effort) and shared with every view through a tiny store, so marking a place read is an update to
// the outside world, not a render.

const seenKey = (reader: Reader) => `mc.places-seen.${reader}`;
const SEEN_KEEP = 500;
const MAIN_KEY = placeKey(MAIN);
const seenCache = new Map<Reader, Record<string, number>>();
const seenListeners = new Set<() => void>();

function loadSeen(reader: Reader): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(seenKey(reader)) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** What this browser has seen where in a channel (the same object until it changes). */
export function seenIn(reader: Reader): Record<string, number> {
  let v = seenCache.get(reader);
  if (!v) seenCache.set(reader, (v = loadSeen(reader)));
  return v;
}

/** Raise what's been seen in some places of a channel; never lowers anything. */
export function markSeenIn(reader: Reader, updates: Record<string, number>): void {
  const was = seenIn(reader);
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
  seenCache.set(reader, next);
  writeLater(seenKey(reader), JSON.stringify(next));
  for (const l of seenListeners) l();
}

const sentKey = (reader: Reader) => `mc.places-sent.${reader}`;
const sentCache = new Map<Reader, string>();

function printOf(marks: Readonly<Record<string, number>>): string {
  const text = JSON.stringify(marks);
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum = (Math.imul(sum, 31) + text.charCodeAt(i)) | 0;
  return `${text.length}:${sum}`;
}

export function isSent(reader: Reader, marks: Readonly<Record<string, number>>): boolean {
  if (!Object.keys(marks).length) return true;
  let sent = sentCache.get(reader);
  try {
    sent ??= localStorage.getItem(sentKey(reader)) ?? undefined;
  } catch {
    // Without storage, what was sent is known until the page reloads.
  }
  return sent === printOf(marks);
}

export function noteSent(reader: Reader, marks: Readonly<Record<string, number>>): void {
  const print = printOf(marks);
  sentCache.set(reader, print);
  try {
    localStorage.setItem(sentKey(reader), print);
  } catch {
    // Not kept: after a restart these marks are sent once more.
  }
}

export { READ_FLOOR };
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

const roomsFromKey = (reader: Reader) => `mc.rooms-from.${reader}`;
const roomsFromCache = new Map<Reader, number>();

export function roomsFrom(reader: Reader): number {
  const known = roomsFromCache.get(reader);
  if (known !== undefined) return known;
  let from = seenIn(reader).main ?? 0;
  try {
    const kept = localStorage.getItem(roomsFromKey(reader));
    if (kept !== null && Number.isSafeInteger(Number(kept))) from = Number(kept);
    else localStorage.setItem(roomsFromKey(reader), String(from));
  } catch {
    // Without storage, the main mark stands in for every room until the page reloads.
  }
  roomsFromCache.set(reader, from);
  return from;
}

export function forgetSeen(reader: Reader): void {
  seenCache.delete(reader);
  roomsFromCache.delete(reader);
  sentCache.delete(reader);
  dropWrite(seenKey(reader));
  try {
    localStorage.removeItem(seenKey(reader));
    localStorage.removeItem(roomsFromKey(reader));
    localStorage.removeItem(sentKey(reader));
  } catch {
    // Without storage there is nothing on the disk to forget.
  }
  for (const l of seenListeners) l();
}

export function useSeen(reader: Reader): Record<string, number> {
  return useSyncExternalStore(
    (l) => (seenListeners.add(l), () => void seenListeners.delete(l)),
    () => seenIn(reader),
  );
}
