// Talking to "kiwi daemon" over its local socket, in the daemon's own protocol (src/daemon/protocol.ts is
// the contract; this follows it, so the CLI and the app reach the same daemon the same way):
//   path: $KIWI_HOME/daemon.sock (a named pipe on Windows: \\.\pipe\kiwi-daemon-<home's tag>)
//   framing: newline-delimited JSON, one request per line, one response per line
//   request:  { "id": number, "verb": string, "token": string, ...params }   (params flat on the request;
//              the token is $KIWI_HOME/daemon.token, which the daemon writes mode 0600 beside its socket)
//   response: { "id": number, "ok": true, ...fields } | { "id": number, "ok": false, "error": string }
//   verbs this shell needs:
//     hello -> { version, machine: pk | null, mxpk, label, person: { pk, name, … } | null, certified }
//     adopt { cert, person: { pk, xpk, name } } -> { ok: true }
//       (cert is the MachineCert the app made for this machine's key)
// It used to send { method, params } and read { result }, which the daemon ignores: every hello
// timed out, so the app never saw its own daemon and never listed this computer.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { readDoing, readSessionAnswer, type AgentDoing, type SessionAnswer, type SessionAsk } from "@kiwi/core/agent-session.ts";
import { readHarnessRow, type HarnessRow } from "@kiwi/core/harnesses.ts";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import { readListNotes, type ListNote } from "@kiwi/core/list-notes.ts";
import { isDeviceKeep } from "@kiwi/core/protocol-checks.ts";
import type { MachineCert } from "@kiwi/core/person.ts";

import type { KeepView } from "./bridge.ts";
import { childEnv } from "./child-env.ts";

export interface HelloResult {
  version: string;
  machine: { pk: string; xpk: string };
  paired: { person: string; name: string; label: string } | null;
  listNotes?: ListNote[];
}

export type AdoptParams = ({ cert: MachineCert } | { links: DeviceLink[] }) & { person: { pk: string; xpk: string; name: string } };

export function kiwiHome(): string {
  return process.env["KIWI_HOME"] ?? path.join(os.homedir(), ".kiwi");
}

export function daemonSocketPath(home: string = kiwiHome()): string {
  // The same name the daemon picks (src/daemon/protocol.ts daemonSock): its home, as a tag.
  if (process.platform === "win32")
    return `\\\\.\\pipe\\kiwi-daemon-${
      home
        .replace(/[^A-Za-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(-64) || "kiwi"
    }`;
  return path.join(home, "daemon.sock");
}

type Reply = { id: number; ok: boolean; error?: string } & Record<string, unknown>;

export class DaemonReplied extends Error {
  constructor(
    message: string,
    readonly code?: unknown,
  ) {
    super(message);
  }
}

class DaemonUnreached extends Error {}

function daemonTokenFile(home: string): string {
  return path.join(home, "daemon.token");
}

function daemonToken(home: string): string | null {
  try {
    const read = fs.readFileSync(daemonTokenFile(home), "utf8").trim();
    return read || null;
  } catch {
    // A daemon from before the token answers without one, and this frame still carries ours.
    return null;
  }
}

function call(home: string, verb: string, params: object = {}, timeoutMs = 5_000): Promise<Reply> {
  const token = daemonToken(home);
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(daemonSocketPath(home));
    let settled = false;
    let connected = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      finish();
    };
    const timer = setTimeout(() => settle(() => reject(new Error("the daemon didn't answer"))), timeoutMs);
    let buf = "";
    conn.on("connect", () => {
      connected = true;
      conn.write(`${JSON.stringify({ ...params, id: 1, verb, ...(token ? { token } : {}) })}\n`);
    });
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      settle(() => {
        try {
          const res = JSON.parse(buf.slice(0, nl)) as Reply;
          if (res.ok) resolve(res);
          else reject(new DaemonReplied(typeof res.error === "string" ? res.error : "the daemon refused", res["code"]));
        } catch (err) {
          // A line that isn't JSON still came from a daemon that is there.
          reject(new DaemonReplied(err instanceof Error ? err.message : String(err)));
        }
      });
    });
    conn.on("error", (err) => settle(() => reject(connected ? err : new DaemonUnreached(err.message, { cause: err }))));
    conn.on("close", () => settle(() => reject(new Error("the daemon closed the connection"))));
  });
}

export type HelloProbe = { kind: "absent" } | { kind: "silent" } | { kind: "unusable" } | { kind: "hello"; hello: HelloResult };

function readHello(r: Reply): HelloResult | null {
  if (typeof r["version"] !== "string" || typeof r["machine"] !== "string" || typeof r["mxpk"] !== "string") return null;
  const person = r["person"] as { pk?: unknown; name?: unknown } | null;
  const notes = readListNotes(r["listNotes"]);
  const label = typeof r["label"] === "string" ? r["label"] : "";
  return {
    version: r["version"],
    machine: { pk: r["machine"], xpk: r["mxpk"] },
    paired: r["certified"] && person && typeof person.pk === "string" ? { person: person.pk, name: typeof person.name === "string" ? person.name : "", label } : null,
    ...(notes.length ? { listNotes: notes } : {}),
  };
}

export async function probeDaemon(home: string = kiwiHome(), timeoutMs = 5_000): Promise<HelloProbe> {
  let reply: Reply;
  try {
    reply = await call(home, "hello", {}, timeoutMs);
  } catch (err) {
    // A refusal or a garbled line is a reply; a socket nobody listens on is no daemon; a timeout or a close is one that said nothing.
    if (err instanceof DaemonReplied) return { kind: "unusable" };
    return err instanceof DaemonUnreached ? { kind: "absent" } : { kind: "silent" };
  }
  const hello = readHello(reply);
  return hello ? { kind: "hello", hello } : { kind: "unusable" };
}

/** The daemon's hello, or null when none is listening (stale socket included) or it has no key yet. */
export async function daemonHello(home: string = kiwiHome(), timeoutMs = 5_000): Promise<HelloResult | null> {
  const probe = await probeDaemon(home, timeoutMs);
  return probe.kind === "hello" ? probe.hello : null;
}

export const daemonAsk = (verb: string, params: object, timeoutMs: number, home: string = kiwiHome()): Promise<Record<string, unknown>> => call(home, verb, params, timeoutMs);

const SESSION_MS = 15_000;

export async function daemonSession(ask: SessionAsk, home: string = kiwiHome()): Promise<SessionAnswer> {
  return readSessionAnswer(await call(home, "session", ask, SESSION_MS));
}

export async function daemonDoing(room: string, home: string = kiwiHome()): Promise<AgentDoing[]> {
  return readDoing((await call(home, "doing", { room }, SESSION_MS))["agents"]);
}

const LOCK_STALE_MS = 30_000;

export interface DaemonLock {
  pid: number;
  ageMs: number;
}

export function readDaemonLock(home: string = kiwiHome(), now: number = Date.now()): DaemonLock | null {
  try {
    const file = path.join(home, "daemon.lock");
    const ageMs = now - fs.statSync(file).mtimeMs;
    const text = fs.readFileSync(file, "utf8").trim();
    const pid = /^\d+$/.test(text) ? Number(text) : 0;
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, ageMs } : null;
  } catch {
    // No lock, or one we can't read, names no holder.
    return null;
  }
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user; anything else means it is gone.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

export function liveDaemonPid(home: string = kiwiHome()): number | null {
  const lock = readDaemonLock(home);
  return lock && lock.ageMs < LOCK_STALE_MS && processRuns(lock.pid) ? lock.pid : null;
}

export type DaemonState = { kind: "running"; hello: HelloResult } | { kind: "slow" } | { kind: "stopped" };

export async function daemonState(home: string = kiwiHome(), timeoutMs = 5_000): Promise<DaemonState> {
  const probe = await probeDaemon(home, timeoutMs);
  switch (probe.kind) {
    case "hello":
      return { kind: "running", hello: probe.hello };
    case "silent":
      return { kind: "slow" };
    case "absent":
      return liveDaemonPid(home) === null ? { kind: "stopped" } : { kind: "slow" };
    case "unusable":
      return { kind: "stopped" };
    default: {
      const never: never = probe;
      throw new Error(`unknown hello probe ${JSON.stringify(never)}`);
    }
  }
}

/** Ask the daemon to stop (an older one, before a newer starts). True once it said it would. */
export async function daemonStop(home: string = kiwiHome(), timeoutMs = 5_000): Promise<boolean> {
  try {
    await call(home, "stop", {}, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

export async function daemonUnpair(home: string = kiwiHome(), timeoutMs = 10_000): Promise<void> {
  await call(home, "unpair", {}, timeoutMs);
}

/** Hand the daemon its cert from the person. Throws when it refuses. */
export async function daemonAdopt(home: string, params: AdoptParams, timeoutMs = 10_000): Promise<void> {
  await call(home, "adopt", params, timeoutMs);
}

export async function daemonHarnesses(home: string = kiwiHome()): Promise<HarnessRow[]> {
  const r = await call(home, "harnesses", {}, 30_000);
  const rows = Array.isArray(r["harnesses"]) ? r["harnesses"] : [];
  return rows.map(readHarnessRow).filter((row): row is HarnessRow => row !== null);
}

export async function daemonKeep(room: string, agents: readonly { pk: string; from: string }[], home: string = kiwiHome()): Promise<KeepView | null> {
  const kept = (await call(home, "keep", { room, agents }, 15_000))["kept"];
  if (!kept || typeof kept !== "object") return null;
  const { links, keep } = kept as Record<string, unknown>;
  return Array.isArray(links) && isDeviceKeep(keep) ? { links: links as DeviceLink[], keep } : null;
}

/**
 * Start `kiwi daemon` for `home`, apart from the app (it outlives a quit). It gets the app's relay:
 * a daemon not yet adopted follows the relay it starts on (src/daemon/pair.ts ensureMachine), and the
 * app's own environment rarely says one (KIWI_RELAY), so without it a self-hosted relay's app
 * would adopt a daemon on the public one.
 */
export const daemonLogPath = (home: string = kiwiHome()): string => path.join(home, "daemon.log");

export const LOG_KEEP_BYTES = 1_000_000;

export function trimDaemonLog(home: string = kiwiHome()): void {
  const file = daemonLogPath(home);
  try {
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) <= LOG_KEEP_BYTES) return;
    fs.copyFileSync(file, `${file}.1`);
    fs.truncateSync(file, 0);
  } catch {
    // A log that can't be trimmed keeps growing; the daemon itself is untouched.
  }
}

function openDaemonLog(home: string): number | "ignore" {
  const file = daemonLogPath(home);
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_KEEP_BYTES) fs.renameSync(file, `${file}.1`);
    return fs.openSync(file, "a", 0o600);
  } catch {
    // A home the app can't write still gets a daemon, only without its log.
    return "ignore";
  }
}

export function noteDaemon(line: string, home: string = kiwiHome()): void {
  try {
    fs.appendFileSync(daemonLogPath(home), `${new Date().toISOString()} app: ${line}\n`, { mode: 0o600 });
  } catch {
    // Same as the daemon's own output: no log is better than no daemon.
  }
}

export function daemonEnv(from: NodeJS.ProcessEnv, home: string, relay: string): NodeJS.ProcessEnv {
  return { ...childEnv(from), KIWI_HOME: home, KIWI_RELAY: relay };
}

/**
 * Starts the daemon on its own, detached from the app on purpose: it hosts the agents, which keep
 * working (and the CLI keeps answering) after the app quits. The app finds it running at its next
 * start and replaces it only when it's older than the app's kiwi. `kiwi daemon stop` ends it.
 */
export function spawnDaemon(bin: string, home: string, relay: string): boolean {
  const log = openDaemonLog(home);
  const child = spawn(bin, ["daemon"], { cwd: os.homedir(), env: daemonEnv(process.env, home, relay), detached: true, stdio: ["ignore", log, log], windowsHide: true });
  if (typeof log === "number") fs.closeSync(log);
  // A binary that won't start shows as no hello (the caller waits for one), not an uncaught error.
  child.on("error", () => {});
  child.unref();
  return child.pid !== undefined;
}
