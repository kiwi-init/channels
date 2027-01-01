import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { bridge } from "@kiwi/secrets/secrets.ts";
import { type Reader, readersIn, roomOf } from "./reader.ts";
import { pendingWrite, writeLater } from "./write-behind.ts";

// What's new where. For each channel and account this browser keeps the last seq it saw there, and how many
// questions there were waiting on this person when they last looked. A closed channel can only say
// "new" (the listing carries its head, not its messages); the open one counts exactly.

/** One channel, as this browser last saw it. */
export interface Mark {
  /** The newest seq seen while the channel was open and in view. */
  seen: number;
  /** Questions to this person still unanswered when they left. */
  needs: number;
}

/** The open channel, counted from its messages (only what reaches this person). */
export interface OpenNews {
  reader: Reader;
  /** Arrived while this tab was in the background, or in a room of it that isn't in view. */
  unread: number;
  needs: number;
  mentions: number;
}

/** Put polled heads onto list rows so unread dots can compare `head` to the mark. */
export function withHeads<T extends { room: string; head?: number }>(rows: T[], heads: Record<string, number>): T[] {
  return rows.map((r) => (heads[r.room] !== undefined ? { ...r, head: heads[r.room] } : r));
}

/** What a row in the channel list shows. */
export interface RowNews {
  /** This is the open channel. */
  open: boolean;
  /** Something arrived since this browser last looked. */
  fresh: boolean;
  /** Exact, for the open channel only. */
  count: number;
  needs: number;
  mentions: number;
}

export type Marks = Readonly<Record<string, Mark>>;

const KEY = "mc.news";
const listeners = new Set<() => void>();
let marks: Marks | null = null;
let open: OpenNews | null = null;

function readMarks(): Marks {
  if (!marks) {
    try {
      marks = (JSON.parse(localStorage.getItem(KEY) ?? "{}") as Marks) ?? {};
    } catch {
      marks = {};
    }
  }
  return marks;
}

function emit() {
  for (const l of listeners) l();
}

function keep(next: Marks) {
  marks = next;
  writeLater(KEY, JSON.stringify(marks));
  emit();
}

const writeMark = (reader: Reader, next: Mark) => keep({ ...readMarks(), [reader]: next });

export const markOf = (all: Marks, reader: Reader): Mark | undefined => all[reader] ?? all[roomOf(reader)];

function sharedOut(all: Marks, room: string): Marks {
  const { [room]: old, ...rest } = all;
  if (!old) return all;
  return { ...Object.fromEntries(readersIn(room).map((reader) => [reader, old])), ...rest };
}

export function forgetNews(reader: Reader): void {
  const { [reader]: gone, ...rest } = sharedOut(readMarks(), roomOf(reader));
  if (gone) keep(rest);
}

const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

if (typeof window !== "undefined") {
  // Another tab read a channel: its dot goes here too.
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY || pendingWrite(KEY) !== undefined) return;
    marks = null;
    emit();
  });
}

/** The channel was in view up to `seq`, with `needs` questions waiting on this person. */
export function markSeen(reader: Reader, seq: number, needs: number) {
  const prev = markOf(readMarks(), reader);
  if (prev && prev.seen >= seq && prev.needs === needs) return;
  writeMark(reader, { seen: Math.max(prev?.seen ?? 0, seq), needs });
}

/** The channel is read up to `seq` without having been in view: what waits on this person still waits. */
export function markSeenTo(reader: Reader, seq: number) {
  const prev = markOf(readMarks(), reader);
  if (prev && prev.seen >= seq) return;
  writeMark(reader, { seen: seq, needs: prev?.needs ?? 0 });
}

export function markNeeds(reader: Reader, needs: number) {
  const prev = markOf(readMarks(), reader);
  if (!prev || prev.needs === needs) return;
  writeMark(reader, { seen: prev.seen, needs });
}

export const needsNow = (reader: Reader, found: number, whole: boolean): number => (whole ? found : Math.max(found, markOf(readMarks(), reader)?.needs ?? 0));

/** A channel seen for the first time starts with nothing new: its first listing isn't a backlog. */
export function startMarks(heads: { reader: Reader; head?: number }[]) {
  const was = readMarks();
  const known = heads.reduce((all, h) => sharedOut(all, roomOf(h.reader)), was);
  const fresh = heads.flatMap((h) => (h.head !== undefined && !known[h.reader] ? [[h.reader, { seen: h.head, needs: 0 }] as const] : []));
  if (known !== was || fresh.length) keep({ ...known, ...Object.fromEntries(fresh) });
}

export function setOpenNews(next: OpenNews | null) {
  if (open === next || (open && next && open.reader === next.reader && open.unread === next.unread && open.needs === next.needs && open.mentions === next.mentions)) return;
  open = next;
  emit();
}

export const useMarks = () => useSyncExternalStore(subscribe, readMarks);
export const useOpenNews = () => useSyncExternalStore(subscribe, () => open);

/** What a channel row shows: the open channel counts, the others compare their head with the mark. */
export function rowNews(row: { reader: Reader; head?: number }, marks: Marks, open: OpenNews | null): RowNews {
  if (open?.reader === row.reader) return { open: true, fresh: open.unread > 0, count: open.unread, needs: open.needs, mentions: open.mentions };
  const mark = markOf(marks, row.reader);
  return { open: false, fresh: !!mark && row.head !== undefined && row.head > mark.seen, count: 0, needs: mark?.needs ?? 0, mentions: 0 };
}

/** The tab's number: what's unread in the open channel, plus one for each other channel with news. */
export function newsTotal(news: RowNews[]): number {
  return news.reduce((n, r) => n + (r.open ? r.count : r.fresh || r.needs ? 1 : 0), 0);
}

export function badgeTotal(news: RowNews[]): number {
  return news.reduce((n, r) => n + (r.open ? r.mentions + r.needs : r.needs ? 1 : 0), 0);
}

/** The next channel with news after `from`, going `dir` through the list and around. */
export function nextWithNews<T>(rows: T[], news: Pick<RowNews, "open" | "fresh" | "needs">[], from: number, dir: 1 | -1): T | null {
  const len = rows.length;
  // Nothing open: start just outside the list, so the first step lands on its first (or last) row.
  if (from < 0) from = dir === 1 ? -1 : len;
  for (let i = 1; i <= len; i++) {
    const at = (((from + dir * i) % len) + len) % len;
    const n = news[at]!;
    if (at !== from && !n.open && (n.fresh || n.needs)) return rows[at]!;
  }
  return null;
}

/** The total in the tab: a dot on its icon, and the app's badge. */
export function useTabNews(total: number, badge: number) {
  useEffect(() => {
    void markIcon(total > 0);
  }, [total]);
  useEffect(() => {
    void bridge()
      ?.setBadge(badge)
      .catch(() => undefined);
  }, [badge]);
}

let plainIcon: string | null = null;
let iconTurn = 0;
async function markIcon(on: boolean) {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return;
  plainIcon ??= link.href;
  const turn = ++iconTurn;
  if (!on) {
    link.href = plainIcon;
    return;
  }
  const img = new Image();
  img.src = plainIcon;
  try {
    await img.decode();
  } catch {
    return;
  }
  if (turn !== iconTurn) return;
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  if (!g) return;
  g.drawImage(img, 0, 0, 64, 64);
  // A dark dot in a light ring, top right: reads on any tab strip.
  g.fillStyle = "#ffffff";
  g.beginPath();
  g.arc(50, 14, 14, 0, 2 * Math.PI);
  g.fill();
  g.fillStyle = "#18181b";
  g.beginPath();
  g.arc(50, 14, 10, 0, 2 * Math.PI);
  g.fill();
  link.href = c.toDataURL("image/png");
}

/** Alt+↓ / Alt+↑: the next (or previous) channel with news. */
export function useNewsKeys<T>(rows: T[], news: RowNews[], current: number, open: (row: T) => void) {
  const go = useEffectEvent((dir: 1 | -1) => {
    const next = nextWithNews(rows, news, current, dir);
    if (next) open(next);
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
      // Ahead of whatever has focus: an arrow on a menu button would open its menu instead.
      e.preventDefault();
      e.stopPropagation();
      go(e.key === "ArrowDown" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}
