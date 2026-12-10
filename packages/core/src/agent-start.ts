import { isSpawnHarness, type SpawnHarness } from "./spawn-harnesses.ts";

export interface AgentStart {
  code: string;
  handle: string;
  folder: string;
  invite: string;
  harness: SpawnHarness;
  model?: string;
  effort?: string;
  nick?: string;
  relay?: string;
  commit?: string;
}

export interface AgentStarted {
  handle: string;
  dir: string;
  place: string | null;
  branch?: string;
}

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
export const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const WORD_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}$/;

export const isWord = (text: string): boolean => WORD_RE.test(text);

const text = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max && !/[\0\n\r]/.test(v);

export function readAgentStart(given: unknown): AgentStart | null {
  if (!given || typeof given !== "object" || Array.isArray(given)) return null;
  const g = given as Record<string, unknown>;
  if (!text(g.code, 400) || !text(g.handle, 32) || !HANDLE_RE.test(g.handle) || !text(g.folder, 1024) || !text(g.invite, 1500)) return null;
  if (!isSpawnHarness(g.harness)) return null;
  if (g.model !== undefined && (typeof g.model !== "string" || !WORD_RE.test(g.model))) return null;
  if (g.effort !== undefined && (typeof g.effort !== "string" || !WORD_RE.test(g.effort))) return null;
  if (g.nick !== undefined && !text(g.nick, 40)) return null;
  if (g.relay !== undefined && (typeof g.relay !== "string" || !/^https?:\/\/[^\s]{1,300}$/.test(g.relay))) return null;
  if (g.commit !== undefined && (typeof g.commit !== "string" || !COMMIT_RE.test(g.commit))) return null;
  return {
    code: g.code.trim(),
    handle: g.handle,
    folder: g.folder,
    invite: g.invite.trim(),
    harness: g.harness,
    ...(g.model ? { model: g.model } : {}),
    ...(g.effort ? { effort: g.effort } : {}),
    ...(typeof g.nick === "string" ? { nick: g.nick.trim() } : {}),
    ...(typeof g.relay === "string" ? { relay: g.relay } : {}),
    ...(typeof g.commit === "string" ? { commit: g.commit } : {}),
  };
}

export function spawnArgs(given: unknown): string[] | null {
  const s = readAgentStart(given);
  if (!s) return null;
  return [
    "spawn",
    "--code",
    s.code,
    "--as",
    s.handle,
    "--folder",
    s.folder,
    "--invite",
    s.invite,
    "--harness",
    s.harness,
    ...(s.model ? ["--model", s.model] : []),
    ...(s.effort ? ["--effort", s.effort] : []),
    ...(s.nick ? ["--nick", s.nick] : []),
    ...(s.relay ? ["--relay", s.relay] : []),
    ...(s.commit ? ["--at", s.commit] : []),
    "--json",
  ];
}

export interface AgentStop {
  code: string;
  handle: string;
}

export type AgentStopped = "stopped" | "stopping" | "not-running";

const STOPPED: readonly AgentStopped[] = ["stopped", "stopping", "not-running"];

export function stopArgs(given: unknown): string[] | null {
  if (!given || typeof given !== "object" || Array.isArray(given)) return null;
  const g = given as Record<string, unknown>;
  if (!text(g.code, 400) || !text(g.handle, 32) || !HANDLE_RE.test(g.handle)) return null;
  return ["run", "--stop", "--code", g.code.trim(), "--as", g.handle, "--json"];
}

export interface AgentSwitch {
  code: string;
  handle: string;
  harness: SpawnHarness;
  model?: string;
}

export interface AgentSwitched {
  harness: SpawnHarness;
  started: boolean;
}

export function switchArgs(given: unknown): string[] | null {
  if (!given || typeof given !== "object" || Array.isArray(given)) return null;
  const g = given as Record<string, unknown>;
  if (!text(g.code, 400) || !text(g.handle, 32) || !HANDLE_RE.test(g.handle) || !isSpawnHarness(g.harness)) return null;
  if (g.model !== undefined && (typeof g.model !== "string" || !WORD_RE.test(g.model))) return null;
  return ["run", "--switch", g.harness, "--code", g.code.trim(), "--as", g.handle, ...(g.model ? ["--model", g.model] : []), "--json"];
}

export function readSwitched(stdout: string): AgentSwitched | null {
  try {
    const o = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
    return isSpawnHarness(o.harness) && typeof o.started === "boolean" ? { harness: o.harness, started: o.started } : null;
  } catch {
    // Not the JSON line kiwi run --switch prints: the switch failed, and stderr says why.
    return null;
  }
}

export function readStopped(stdout: string): AgentStopped | null {
  try {
    const o = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
    return STOPPED.find((s) => s === o.stopped) ?? null;
  } catch {
    // Not the JSON line kiwi run --stop prints: the stop failed, and stderr says why.
    return null;
  }
}

export function readStarted(stdout: string): AgentStarted | null {
  try {
    const o = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
    if (typeof o.handle !== "string" || typeof o.dir !== "string" || (o.place !== null && typeof o.place !== "string")) return null;
    return { handle: o.handle, dir: o.dir, place: o.place, ...(typeof o.branch === "string" ? { branch: o.branch } : {}) };
  } catch {
    // Not the JSON line kiwi spawn prints: the start failed, and stderr says why.
    return null;
  }
}
