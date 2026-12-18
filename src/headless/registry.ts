import { spawn as spawnChild } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isSpawnHarness, type SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
import { loadConfig } from "../config.ts";
import { withLock, type Config } from "../config/file.ts";
import { home, writePrivate } from "../config/paths.ts";
import { holderGone } from "../hold.ts";
import { selfArgv } from "../hooks/self.ts";
import { pidAlive, processStart } from "../pid.ts";
import { seatRecordFor } from "../daemon/reach.ts";

export interface RunnerEntry {
  alias: string;
  as: string;
  dir: string;
  harness: SpawnHarness;
  model?: string;
  effort?: string;
  session?: string;
  at: number;
}

const file = () => join(home(), "agents", "runners.json");

export const agentLog = (handle: string): string => join(home(), "agents", "logs", `${handle}.log`);

const keyOf = (e: Pick<RunnerEntry, "alias" | "as">) => `${e.alias}/${e.as}`;

function clean(x: unknown): RunnerEntry | null {
  if (!x || typeof x !== "object") return null;
  const e = x as Record<string, unknown>;
  if (typeof e.alias !== "string" || typeof e.as !== "string" || typeof e.dir !== "string" || !isSpawnHarness(e.harness)) return null;
  return {
    alias: e.alias,
    as: e.as,
    dir: e.dir,
    harness: e.harness,
    ...(typeof e.model === "string" ? { model: e.model } : {}),
    ...(typeof e.effort === "string" ? { effort: e.effort } : {}),
    ...(typeof e.session === "string" ? { session: e.session } : {}),
    at: typeof e.at === "number" ? e.at : 0,
  };
}

export function readRunners(): RunnerEntry[] {
  try {
    const raw = JSON.parse(readFileSync(file(), "utf8")) as unknown;
    return Array.isArray(raw) ? raw.flatMap((x) => clean(x) ?? []) : [];
  } catch {
    // No list yet, or one that can't be read: no runners to bring back.
    return [];
  }
}

function writeRunners(all: RunnerEntry[]): void {
  const path = file();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivate(tmp, JSON.stringify(all, null, 2) + "\n");
  renameSync(tmp, path);
}

function change(edit: (all: RunnerEntry[]) => RunnerEntry[]): void {
  mkdirSync(dirname(file()), { recursive: true });
  withLock(`${file()}.lock`, () => writeRunners(edit(readRunners())));
}

export function keepRunner(entry: Omit<RunnerEntry, "at" | "session">): void {
  change((all) => {
    const was = all.find((e) => keyOf(e) === keyOf(entry));
    const kept = { ...entry, ...(was?.session && was.harness === entry.harness && was.dir === entry.dir ? { session: was.session } : {}), at: Date.now() };
    return [...all.filter((e) => keyOf(e) !== keyOf(entry)), kept];
  });
}

export function noteSession(alias: string, as: string, session: string): void {
  change((all) => all.map((e) => (keyOf(e) === keyOf({ alias, as }) ? { ...e, session } : e)));
}

export function forgetSession(alias: string, as: string): void {
  change((all) =>
    all.map((e) => {
      if (keyOf(e) !== keyOf({ alias, as })) return e;
      const kept = { ...e };
      delete kept.session;
      return kept;
    }),
  );
}

export function forgetRunner(alias: string, as: string): void {
  change((all) => all.filter((e) => keyOf(e) !== keyOf({ alias, as })));
}

export function sessionOf(alias: string, as: string): string | undefined {
  return readRunners().find((e) => keyOf(e) === keyOf({ alias, as }))?.session;
}

type Liveness = "running" | "down" | "gone";

function runnerState(e: RunnerEntry): Liveness {
  let cfg;
  try {
    cfg = loadConfig();
  } catch {
    // A config that can't be read right now: leave the runner be.
    return "running";
  }
  if (!cfg.channels[e.alias] || !existsSync(e.dir)) return "gone";
  const record = seatRecordFor(cfg, e.alias, e.as);
  if (!record) return "gone";
  return record.runner && record.hold && !holderGone(record.hold) ? "running" : "down";
}

function runnerPid(cfg: Config, alias: string, as: string): number | null {
  const record = seatRecordFor(cfg, alias, as);
  const hold = record?.runner ? record.hold : undefined;
  return hold?.holder && !holderGone(hold) ? hold.holder.pid : null;
}

const STOP_WAIT_MS = 15_000;

const stopFile = (alias: string, as: string) => join(home(), "agents", "stop", `${alias}--${as}`);

export type StopAsk = "now" | "after-turn";

/**
 * Windows has no SIGTERM a process can catch, and no SIGUSR2 at all: a kill there ends the runner
 * at once, leaving its harness running and its seat held. So on Windows a stop is asked in a file
 * the runner reads every second.
 */
export function askStop(alias: string, as: string, how: StopAsk): void {
  const path = stopFile(alias, as);
  mkdirSync(dirname(path), { recursive: true });
  writePrivate(path, how);
}

export function stopAsked(alias: string, as: string): StopAsk | null {
  try {
    const how = readFileSync(stopFile(alias, as), "utf8").trim();
    return how === "now" || how === "after-turn" ? how : null;
  } catch {
    // No file: nobody asked.
    return null;
  }
}

export function clearStop(alias: string, as: string): void {
  rmSync(stopFile(alias, as), { force: true });
}

export async function stopRunner(
  cfg: Config,
  alias: string,
  as: string,
  waitMs = STOP_WAIT_MS,
  afterTurn = false,
  platform: NodeJS.Platform = process.platform,
): Promise<"stopped" | "stopping" | "not-running"> {
  forgetRunner(alias, as);
  clearClaim(alias, as);
  const pid = runnerPid(cfg, alias, as);
  if (pid === null) return "not-running";
  if (platform === "win32") askStop(alias, as, afterTurn ? "after-turn" : "now");
  else
    try {
      process.kill(pid, afterTurn ? "SIGUSR2" : "SIGTERM");
    } catch {
      // It ended between the look and the signal: it's stopped all the same.
      return "stopped";
    }
  const until = Date.now() + waitMs;
  while (pidAlive(pid) && Date.now() < until) await Bun.sleep(100);
  return pidAlive(pid) ? "stopping" : "stopped";
}

export function runArgs(e: Pick<RunnerEntry, "alias" | "as" | "harness" | "model" | "effort">): string[] {
  return ["run", "--harness", e.harness, "-c", e.alias, "--as", e.as, ...(e.model ? ["--model", e.model] : []), ...(e.effort ? ["--effort", e.effort] : [])];
}

export const AGENT_LOG_KEEP_BYTES = 1_000_000;

function rotate(log: string): void {
  try {
    if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > AGENT_LOG_KEEP_BYTES) renameSync(log, `${log}.1`);
  } catch {
    // A log that can't be moved aside keeps growing; the agent still starts.
  }
}

export function detach(argv: readonly string[], dir: string, log: string, env: Record<string, string | undefined>, ended?: (code: number | null) => void): number | null {
  mkdirSync(dirname(log), { recursive: true });
  rotate(log);
  const fd = openSync(log, "a");
  try {
    const child = spawnChild(argv[0]!, argv.slice(1), { cwd: dir, detached: true, stdio: ["ignore", fd, fd], env, windowsHide: true });
    if (ended) child.once("exit", (code) => ended(code));
    child.unref();
    return child.pid ?? null;
  } finally {
    closeSync(fd);
  }
}

const SESSION_ENV = ["KIWI_SEAT_TOKEN", "KIWI_CHANNEL", "KIWI_AS"];

const RETRY_MS = 60_000;

const claimFile = (e: Pick<RunnerEntry, "alias" | "as">) => join(home(), "agents", "starting", `${e.alias}--${e.as}`);

function claimGone(path: string): boolean {
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { pid?: unknown; started?: unknown };
    if (typeof parsed.pid !== "number" || typeof parsed.started !== "string") return false;
    if (!pidAlive(parsed.pid)) return true;
    const started = processStart(parsed.pid);
    return started !== null && started !== parsed.started;
  } catch {
    // Empty or unreadable claim file: fall back to age-based expiry.
    return false;
  }
}

export function clearClaim(alias: string, as: string): void {
  try {
    rmSync(claimFile({ alias, as }), { force: true });
  } catch {
    // Claim already gone or path unreadable.
  }
}

function noteClaim(e: Pick<RunnerEntry, "alias" | "as">, pid: number): void {
  const started = processStart(pid);
  if (started === null) return;
  const path = claimFile(e);
  try {
    writePrivate(path, JSON.stringify({ pid, started }) + "\n");
  } catch {
    // Claim file stays valid with age-based expiry if PID metadata cannot be written.
  }
}

export function claimStart(e: Pick<RunnerEntry, "alias" | "as">, now = Date.now()): boolean {
  const path = claimFile(e);
  mkdirSync(dirname(path), { recursive: true });
  try {
    const fresh = now - statSync(path).mtimeMs < RETRY_MS;
    if (fresh && !claimGone(path)) return false;
    rmSync(path, { force: true });
  } catch {
    // No claim yet: take it below.
  }
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch {
    // Another process took it first: that one starts the runner.
    return false;
  }
}

export interface Revived {
  started: string[];
  forgot: string[];
}

export function revive(now = Date.now(), start: (e: RunnerEntry) => number | null = startRunner): Revived {
  const out: Revived = { started: [], forgot: [] };
  for (const e of readRunners()) {
    const state = runnerState(e);
    if (state === "gone") {
      forgetRunner(e.alias, e.as);
      clearClaim(e.alias, e.as);
      out.forgot.push(keyOf(e));
      continue;
    }
    if (state === "running" || !claimStart(e, now)) continue;
    const pid = start(e);
    if (pid !== null) {
      noteClaim(e, pid);
      out.started.push(keyOf(e));
    } else clearClaim(e.alias, e.as);
  }
  return out;
}

function startRunner(e: RunnerEntry): number | null {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SESSION_ENV.includes(k)));
  return detach([...selfArgv(), ...runArgs(e)], e.dir, agentLog(e.as), { ...env, KIWI_HARNESS: "" });
}
