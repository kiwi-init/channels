import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { keepHeld } from "@kiwi/core/client.ts";
import { keepSeen, type ChannelAccess } from "@kiwi/core/crypto.ts";
import { procInfo } from "../ancestry.ts";
import { pidAlive, processStart, zombie } from "../pid.ts";
import { home, writePrivate } from "./paths.ts";
import type { TmuxPlace } from "../tmux-pane.ts";
import type { McodeSession } from "../mcode.ts";

export interface ChannelConfig extends ChannelAccess {
  relay: string;
  code: string;
  as?: string;
  owner?: string;
  person?: string;
  title?: string;
}

interface SeatHold {
  key: string;
  at: number;
  holder?: { pid: number; started: string };
  up?: true;
}

export type LaunchRecord = { kind: "replayable"; args: string[]; env: string[] } | { kind: "not-replayable"; flags: string[]; env: string[] };

export interface SeatRecord {
  alias: string;
  as: string;
  harness?: "claude" | "codex" | "gemini" | "cursor" | "grok" | "opencode" | "kimi" | "mimo" | "grok-bot" | "pi" | "zcode" | "agy" | "deepcode" | "mcode";
  session?: string;
  harnessSession?: string;
  mcode?: McodeSession;
  bin?: string;
  pid?: number;
  started?: string;
  upKey?: string;
  at?: number;
  seen?: number;
  plain?: true;
  model?: string;
  tmux?: TmuxPlace;
  launch?: LaunchRecord;
  launcher?: string;
  hold?: SeatHold;
  holds?: number;
  loop?: true;
  runner?: true;
}

export interface SeatTaken {
  alias: string;
  as: string;
  from: string;
  dir: string;
  at: number;
}

export interface SeatOffered {
  alias: string;
  as: string;
  session: string;
  dir: string;
  at: number;
}

export interface SeatTook {
  alias: string;
  as: string;
  from: string;
  to: string;
  dir: string;
  quiet: number;
  at: number;
}

export function allSeats(cfg: Pick<Config, "bindings">): SeatRecord[] {
  return Object.values(cfg.bindings ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v]));
}

export function dropSeats(cfg: Config, drop: (b: SeatRecord) => boolean): void {
  for (const [dir, v] of Object.entries(cfg.bindings ?? {})) {
    const kept = (Array.isArray(v) ? v : [v]).filter((b) => !drop(b));
    if (!kept.length) delete cfg.bindings![dir];
    else cfg.bindings![dir] = kept.length === 1 ? kept[0]! : kept;
  }
}

interface PendingJoin {
  code: string;
  relay: string;
  as: string;
  alias: string;
  requestId: string;
}

export interface Config {
  default?: string;
  channels: Record<string, ChannelConfig>;
  aside?: unknown;
  pending?: Record<string, PendingJoin>;
  asking?: Record<string, { as: string; at: number; pk?: string }>;
  bindings?: Record<string, SeatRecord | SeatRecord[]>;
  taken?: SeatTaken[];
  took?: SeatTook[];
  offered?: SeatOffered[];
  claudeHooks?: "on" | "off";
  harnessHooks?: Partial<Record<"codex" | "gemini" | "cursor" | "grok" | "kimi" | "pi" | "mimo" | "zcode" | "agy", "on" | "off">>;
  zcodeHooksTurnedOn?: string[];
  wakeOff?: string[];
  wakeHooks?: Record<string, WakeHook>;
  contextLine?: "on" | "off";
}

export const contextLineOn = (cfg: Pick<Config, "contextLine">): boolean => cfg.contextLine !== "off";

export interface WakeHook {
  url: string;
  authorization?: string;
}

export function loadConfig(): Config {
  const path = join(home(), "config.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    // No config yet is an empty one. One that can't be read is not: it may name channels and their owners.
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return { channels: {} };
    throw err;
  }
  try {
    return JSON.parse(text) as Config;
  } catch (err) {
    // A bare parse error names no file; say which one and what to do with it.
    throw new Error(`${path} isn't valid JSON (${err instanceof Error ? err.message : String(err)}): fix it, or move it aside and join your channels again`, { cause: err });
  }
}

export function saveConfig(cfg: Config): void {
  writePrivate(join(home(), "config.json"), JSON.stringify(cfg, null, 2) + "\n");
}

export function lockedConfig<T>(fn: () => T): T {
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  return withLock(join(home(), "config.lock"), fn);
}

export function updateConfig(change: (cfg: Config) => void): Config {
  return lockedConfig(() => {
    const cfg = loadConfig();
    change(cfg);
    lastLook();
    saveConfig(cfg);
    return cfg;
  });
}

const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const LOCK_UNWRITTEN_MS = 2_000;
const LOCK_AHEAD_MS = 86_400_000;
const PID_MAX = 2 ** 32 - 1;

interface LockOwner {
  token: string;
  pid: number;
  space: string | null;
  start: string | null;
}

function lockOwner(lock: string): LockOwner | null {
  try {
    const token = readFileSync(join(lock, "owner"), "utf8");
    const [number, random, ...start] = token.split(":");
    const pid = /^\d+$/.test(number ?? "") ? Number(number) : 0;
    return pid > 0 && pid <= PID_MAX ? { token, pid, space: random?.split("@")[1] || null, start: start.join(":") || null } : null;
  } catch {
    return null;
  }
}

function pidSpace(): string | null {
  if (process.platform !== "linux") return process.platform;
  try {
    return /\d+/.exec(readlinkSync("/proc/self/ns/pid"))?.[0] ?? null;
  } catch {
    // No /proc to ask: whose process numbers these are is unknown.
    return null;
  }
}

let me: { space: string | null; start: string | null } | undefined;

const self = () => (me ??= { space: pidSpace(), start: processStart(process.pid) });

function lockToken(): string {
  const { space, start } = self();
  return `${process.pid}:${randomUUID()}${space ? `@${space}` : ""}${start ? `:${start}` : ""}`;
}

const elsewhere = (owner: LockOwner): boolean => owner.space !== null && owner.space !== self().space;

function lockAge(lock: string): number | null {
  const taken = statSync(lock, { throwIfNoEntry: false });
  if (!taken) return null;
  const age = Date.now() - taken.mtimeMs;
  return age < -LOCK_AHEAD_MS ? Infinity : Math.max(0, age);
}

type StartOf = (pid: number) => string | null;

const startNow: StartOf = (pid) => (zombie(pid) ? null : processStart(pid));

function abandoned(lock: string, startOf: StartOf): boolean {
  const age = lockAge(lock);
  if (age === null) return false;
  const owner = lockOwner(lock);
  if (!owner) return age > LOCK_UNWRITTEN_MS;
  if (elsewhere(owner)) return age > LOCK_STALE_MS;
  if (!pidAlive(owner.pid)) return true;
  return age > LOCK_STALE_MS && (owner.start === null || startOf(owner.pid) !== owner.start);
}

function takeOver(lock: string, startOf: StartOf): boolean {
  const turn = `${lock}.taking`;
  try {
    mkdirSync(turn);
  } catch {
    // Another command is taking the lock over. One that died doing it leaves this folder: it goes after 30 s.
    if ((lockAge(turn) ?? 0) > LOCK_STALE_MS) rmSync(turn, { recursive: true, force: true });
    return false;
  }
  try {
    if (!abandoned(lock, startOf)) return false;
    rmSync(lock, { recursive: true, force: true });
    return true;
  } finally {
    rmSync(turn, { recursive: true, force: true });
  }
}

function whoHolds(lock: string, startOf: StartOf): string {
  const owner = lockOwner(lock);
  if (!owner) return "if no kiwi is running, delete it";
  const seconds = Math.round((lockAge(lock) ?? 0) / 1000);
  const since = seconds < 120 ? `for ${seconds} s` : seconds < Infinity ? `for ${Math.round(seconds / 60)} min` : "since before the clock was set back";
  if (elsewhere(owner)) return `a process in another container or system has held it ${since}. Try again: after 30 s it is free`;
  if (owner.start === null || startOf(owner.pid) !== owner.start) return `process ${owner.pid} has held it ${since}`;
  const name = procInfo(owner.pid)?.name;
  return `process ${owner.pid}${name ? ` (${name})` : ""} has held it ${since}. It is free again when that process ends, or goes on if it is paused`;
}

interface Taken {
  lock: string;
  token: string;
  changed: string[];
}

const taken: Taken[] = [];

export function lastLook(): void {
  const lost = taken.find((t) => lockOwner(t.lock)?.token !== t.token);
  if (!lost) return;
  const changed = lost.changed.length ? `. Already changed before that: ${lost.changed.join(", ")}` : "";
  throw new Error(`config.json was not saved, because another command took ${lost.lock} over while this one was paused: try again${changed}`);
}

export function changing(path: string, change: () => void): void {
  lastLook();
  change();
  taken.at(-1)?.changed.push(path);
}

export function withLock<T>(lock: string, fn: () => T, waitMs = LOCK_WAIT_MS): T {
  const token = lockToken();
  const starts = new Map<number, string | null>();
  const startOf: StartOf = (pid) => {
    const start = starts.get(pid) ?? startNow(pid);
    starts.set(pid, start);
    return start;
  };
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (performance.now() > deadline) throw new Error(`couldn't lock ${lock}: ${whoHolds(lock, startNow)}`);
      if (abandoned(lock, startOf) && takeOver(lock, startOf)) continue;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  try {
    writeFileSync(join(lock, "owner"), token);
  } catch (err) {
    try {
      rmdirSync(lock);
    } catch {
      // It isn't empty: another command took it over meanwhile, or an owner file was begun. That one goes after 2 s.
    }
    throw new Error(`couldn't lock ${lock}: its owner file can't be written (${err instanceof Error ? err.message : String(err)})`, { cause: err });
  }
  taken.push({ lock, token, changed: [] });
  try {
    return fn();
  } finally {
    taken.pop();
    if (lockOwner(lock)?.token === token) rmSync(lock, { recursive: true, force: true });
  }
}

export function saveAccess(alias: string, access: ChannelAccess): void {
  updateConfig((cfg) => {
    const c = cfg.channels[alias];
    if (c) cfg.channels[alias] = { ...c, ...keepHeld(c, access), ...keepSeen(c, access), ...(access.signedTitle ? { signedTitle: true } : {}) };
  });
}
