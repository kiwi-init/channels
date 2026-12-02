import { readFileSync } from "node:fs";
import { join } from "node:path";
import { home, writePrivate } from "../config.ts";

export interface RunningSeat {
  alias: string;
  as: string;
}

export interface StoppedSeat extends RunningSeat {
  at: number;
  why: string;
}

interface Sample {
  boot: string;
  at: number;
  seats: RunningSeat[];
}

interface RunningFile extends Sample {
  since: number;
  misses: Record<string, number>;
  stopped: StoppedSeat[];
  previous?: Sample;
}

const DROP_AFTER_MISSES = 2;

export const SHORT_BOOT_MS = 5 * 60_000;

const keyOf = (s: RunningSeat): string => `${s.alias}\u0000${s.as}`;

const fileOf = (dir: string): string => join(dir, "running.json");

const seatOf = (s: RunningSeat): RunningSeat => ({ alias: s.alias, as: s.as });

function seatsFrom(v: unknown): RunningSeat[] | null {
  if (!Array.isArray(v)) return null;
  const seats = v.flatMap((s): RunningSeat[] =>
    typeof s === "object" && s !== null && "alias" in s && "as" in s && typeof s.alias === "string" && typeof s.as === "string" ? [{ alias: s.alias, as: s.as }] : [],
  );
  return seats.length === v.length ? seats : null;
}

function stoppedFrom(v: unknown): StoppedSeat[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((s): StoppedSeat[] =>
    typeof s === "object" &&
    s !== null &&
    "alias" in s &&
    "as" in s &&
    "at" in s &&
    "why" in s &&
    typeof s.alias === "string" &&
    typeof s.as === "string" &&
    typeof s.at === "number" &&
    typeof s.why === "string"
      ? [{ alias: s.alias, as: s.as, at: s.at, why: s.why }]
      : [],
  );
}

function sampleFrom(v: unknown): Sample | null {
  if (typeof v !== "object" || v === null || !("boot" in v) || !("at" in v) || !("seats" in v)) return null;
  const seats = seatsFrom(v.seats);
  return typeof v.boot === "string" && typeof v.at === "number" && seats ? { boot: v.boot, at: v.at, seats } : null;
}

function missesFrom(v: unknown): Record<string, number> {
  if (typeof v !== "object" || v === null) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number"));
}

export function readRunning(dir: string = home()): RunningFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(fileOf(dir), "utf8"));
  } catch {
    // No file yet (no daemon has sampled on this computer), or a torn one: no evidence.
    return null;
  }
  const sample = sampleFrom(raw);
  if (!sample || typeof raw !== "object" || raw === null) return null;
  const previous = "previous" in raw ? sampleFrom(raw.previous) : null;
  const since = "since" in raw && typeof raw.since === "number" ? raw.since : sample.at;
  return {
    ...sample,
    since,
    misses: "misses" in raw ? missesFrom(raw.misses) : {},
    stopped: "stopped" in raw ? stoppedFrom(raw.stopped) : [],
    ...(previous ? { previous } : {}),
  };
}

const useful = (file: RunningFile): boolean => file.seats.length > 0 && file.at - file.since >= SHORT_BOOT_MS;

function carried(file: RunningFile): Sample {
  const ended: Sample = { boot: file.boot, at: file.at, seats: file.seats.map(seatOf) };
  if (useful(file) || !file.previous) return ended;
  const known = new Set(file.previous.seats.map(keyOf));
  return { ...file.previous, seats: [...file.previous.seats, ...ended.seats.filter((s) => !known.has(keyOf(s)))] };
}

export function nextRunning(file: RunningFile | null, boot: string, alive: readonly RunningSeat[], now: number, whyGone: (s: RunningSeat) => string = () => "its session ended"): RunningFile {
  if (!file || file.boot !== boot) {
    const previous = file ? carried(file) : undefined;
    return { boot, at: now, since: now, seats: alive.map(seatOf), misses: {}, stopped: [], ...(previous ? { previous } : {}) };
  }
  const here = new Set(alive.map(keyOf));
  const misses: Record<string, number> = {};
  const gone: StoppedSeat[] = [];
  const kept = file.seats.filter((s) => {
    if (here.has(keyOf(s))) return true;
    const missed = (file.misses[keyOf(s)] ?? 0) + 1;
    if (missed >= DROP_AFTER_MISSES) {
      gone.push({ ...seatOf(s), at: now, why: whyGone(s) });
      return false;
    }
    misses[keyOf(s)] = missed;
    return true;
  });
  const known = new Set(kept.map(keyOf));
  const goneKeys = new Set(gone.map(keyOf));
  const stopped = [...file.stopped.filter((s) => !here.has(keyOf(s)) && !goneKeys.has(keyOf(s))), ...gone];
  return {
    boot,
    at: now,
    since: file.since,
    seats: [...kept, ...alive.filter((s) => !known.has(keyOf(s))).map(seatOf)],
    misses,
    stopped,
    ...(file.previous ? { previous: file.previous } : {}),
  };
}

export function noteRunning(dir: string, boot: string, alive: readonly RunningSeat[], now = Date.now(), whyGone?: (s: RunningSeat) => string): void {
  writePrivate(fileOf(dir), JSON.stringify(nextRunning(readRunning(dir), boot, alive, now, whyGone)));
}

export function beforeThisBoot(file: RunningFile | null, boot: string): Sample | null {
  if (!file) return null;
  if (file.boot !== boot) return carried(file);
  return file.previous ?? null;
}

export function stoppedThisBoot(file: RunningFile | null, boot: string): StoppedSeat[] {
  return file && file.boot === boot ? file.stopped : [];
}
