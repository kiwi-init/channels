import type { Reader } from "./reader.ts";
import { dropWrite, writeLater } from "./write-behind.ts";

export type Stretch = readonly [from: number, upTo: number];

const KINDS = ["waiting", "passed", "threads", "settled"] as const;
type Unopened = Readonly<Record<(typeof KINDS)[number], readonly Stretch[]>>;
export type ShownIn = "place" | "thread";

const KEEP = 2_000;
const NONE: Unopened = { waiting: [], passed: [], threads: [], settled: [] };
const keyOf = (reader: Reader): string => `kiwi:unopened:${reader}`;
const known = new Map<Reader, Unopened>();
const fresh = new Map<Reader, number[]>();
const listeners = new Set<() => void>();

const isStretch = (x: unknown): x is Stretch => Array.isArray(x) && x.length === 2 && x.every(Number.isSafeInteger) && x[0] <= x[1];

function joined(list: readonly Stretch[]): readonly Stretch[] {
  const out: [number, number][] = [];
  for (const [from, upTo] of list.toSorted((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], upTo);
    else out.push([from, upTo]);
  }
  return out.slice(-KEEP);
}

function indexIn(list: readonly Stretch[], seq: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((list[mid]?.[1] ?? 0) < seq) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function holds(list: readonly Stretch[], seq: number): boolean {
  const at = list[indexIn(list, seq)];
  return at !== undefined && at[0] <= seq;
}

function without(list: readonly Stretch[], seqs: readonly number[]): readonly Stretch[] {
  const gone = Map.groupBy(
    seqs.filter((seq) => holds(list, seq)).toSorted((a, b) => a - b),
    (seq) => indexIn(list, seq),
  );
  if (!gone.size) return list;
  const left = list.flatMap(([from, upTo], i) => {
    const out: Stretch[] = [];
    let next = from;
    for (const seq of gone.get(i) ?? []) {
      if (seq > next) out.push([next, seq - 1]);
      next = seq + 1;
    }
    return next <= upTo ? [...out, [next, upTo] as const] : out;
  });
  return left.slice(-KEEP);
}

const upToOnly = (list: readonly Stretch[], end: number): readonly Stretch[] => list.flatMap(([from, upTo]) => (from > end ? [] : [[from, Math.min(upTo, end)] as const]));
const after = (list: readonly Stretch[], end: number): readonly Stretch[] => list.flatMap(([from, upTo]) => (upTo <= end ? [] : [[Math.max(from, end + 1), upTo] as const]));
const same = (a: readonly Stretch[], b: readonly Stretch[]): boolean => a === b || (a.length === b.length && a.every(([from, upTo], i) => from === b[i]?.[0] && upTo === b[i]?.[1]));

const listOf = (kept: object, kind: string): readonly Stretch[] => {
  const list: unknown = Reflect.get(kept, kind);
  return Array.isArray(list) ? joined(list.filter(isStretch)) : [];
};

function stored(reader: Reader): Unopened {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(keyOf(reader)) ?? "null");
    return typeof kept === "object" && kept !== null ? { waiting: listOf(kept, "waiting"), passed: listOf(kept, "passed"), threads: listOf(kept, "threads"), settled: listOf(kept, "settled") } : NONE;
  } catch {
    // Without storage, or with something unreadable in it, the numbers last until the page reloads.
    return NONE;
  }
}

function held(reader: Reader): Unopened {
  let is = known.get(reader);
  if (!is) known.set(reader, (is = stored(reader)));
  return is;
}

function keep(reader: Reader, change: Partial<Unopened>): void {
  const was = held(reader);
  const next = { ...was };
  for (const kind of KINDS) {
    const list = change[kind];
    if (list && !same(was[kind], list)) next[kind] = list;
  }
  if (KINDS.every((kind) => next[kind] === was[kind])) return;
  known.set(reader, next);
  writeLater(keyOf(reader), JSON.stringify(next));
  if (next.passed !== was.passed || next.threads !== was.threads) for (const l of listeners) l();
}

function now(reader: Reader): Unopened {
  const seqs = fresh.get(reader);
  if (seqs) {
    fresh.delete(reader);
    const { waiting, passed, threads, settled } = held(reader);
    const isKnown = (seq: number) => holds(settled, seq) || (holds(passed, seq) && holds(threads, seq));
    keep(reader, { waiting: joined([...waiting, ...seqs.flatMap((seq) => (isKnown(seq) ? [] : [[seq, seq] as const]))]) });
  }
  return held(reader);
}

export function noteUnopened(reader: Reader, seqs: readonly number[]): void {
  const waits = fresh.get(reader);
  if (waits) return void waits.push(...seqs);
  fresh.set(reader, [...seqs]);
  setTimeout(() => now(reader), 0);
}

export function noteOpened(reader: Reader, seqs: readonly number[]): void {
  const { waiting } = now(reader);
  if (waiting.length) keep(reader, { waiting: without(waiting, seqs) });
}

export function notePassed(reader: Reader, upTo: number, floor: number, shownIn: ShownIn, shown: (late: readonly Stretch[]) => readonly number[]): void {
  const { waiting, passed, threads } = now(reader);
  if (!waiting.length && !passed.length && !threads.length) return;
  const late = upToOnly(waiting, upTo);
  const all = (list: readonly Stretch[]) => after(late.length ? joined([...list, ...late]) : list, floor);
  const [places, replies] = [all(passed), all(threads)];
  keep(reader, {
    waiting: after(waiting, upTo),
    passed: without(places, shown(places)),
    threads: shownIn === "thread" ? without(replies, shown(replies)) : replies,
  });
}

export function settleUnopened(reader: Reader, upTo: number): void {
  const { waiting, passed, threads, settled } = now(reader);
  keep(reader, { waiting: after(waiting, upTo), passed: after(passed, upTo), threads: after(threads, upTo), settled: joined([...settled, [0, upTo]]) });
}

export const lateIn = (reader: Reader, where: ShownIn): readonly Stretch[] => now(reader)[where === "thread" ? "threads" : "passed"];

export function watchPassed(l: () => void): () => void {
  listeners.add(l);
  return () => void listeners.delete(l);
}

export function forgetUnopened(reader: Reader): void {
  known.delete(reader);
  fresh.delete(reader);
  dropWrite(keyOf(reader));
  try {
    localStorage.removeItem(keyOf(reader));
  } catch {
    // Without storage there is nothing on the disk to forget.
  }
  for (const l of listeners) l();
}
