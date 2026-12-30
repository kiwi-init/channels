import { isWord, type AgentStart, type AgentStopped } from "./agent-start.ts";
import { readHarnessRow, type HarnessRow } from "./harnesses.ts";

export interface RemotePlaces {
  on: boolean;
  home: string | null;
  recent: string[];
  harnesses: HarnessRow[];
}

export interface RemoteFolders {
  path: string;
  parent: string | null;
  folders: string[];
  more: boolean;
  git: boolean;
}

export interface RemoteHere {
  on: boolean;
  online: boolean;
}

const REMOTE_REFUSALS = ["off", "folder", "taken", "invite", "harness", "unknown", "stale", "bad-args", "not-allowed", "reused", "unknown-verb", "failed", "newer"] as const;
export type RemoteRefusal = (typeof REMOTE_REFUSALS)[number];

export const isRemoteRefusal = (v: unknown): v is RemoteRefusal => (REMOTE_REFUSALS as readonly unknown[]).includes(v);

const PATH_MAX = 1_024;

const folder = (v: unknown): string | null => (typeof v === "string" && !!v && v.length <= PATH_MAX && !/[\0\n\r]/.test(v) ? v : null);
const folders = (v: unknown, max: number): string[] => (Array.isArray(v) ? v.slice(0, max).flatMap((f) => folder(f) ?? []) : []);

export const isRemoteFolder = (v: unknown): v is string => folder(v) !== null;

export function readRemotePlaces(r: Record<string, unknown>): RemotePlaces | null {
  if (typeof r.on !== "boolean") return null;
  const rows = Array.isArray(r.harnesses) ? r.harnesses : [];
  return { on: r.on, home: folder(r.home), recent: folders(r.recent, 8), harnesses: rows.flatMap((x) => readHarnessRow(x) ?? []) };
}

export function readRemoteFolders(r: Record<string, unknown>): RemoteFolders | null {
  const path = folder(r.path);
  return path ? { path, parent: folder(r.parent), folders: folders(r.folders, 300), more: r.more === true, git: r.git === true } : null;
}

export function readRemoteHere(r: Record<string, unknown>): RemoteHere | null {
  return typeof r.on === "boolean" ? { on: r.on, online: r.online === true } : null;
}

export function readRemoteStopped(r: Record<string, unknown>): AgentStopped | null {
  return r.stopped === "stopped" || r.stopped === "stopping" || r.stopped === "not-running" ? r.stopped : null;
}

export function remoteStartArgs(s: AgentStart): Record<string, string> {
  return {
    code: s.code,
    handle: s.handle,
    invite: s.invite,
    harness: s.harness,
    folder: s.folder,
    ...(s.model && isWord(s.model) ? { model: s.model } : {}),
    ...(s.effort && isWord(s.effort) ? { effort: s.effort } : {}),
    ...(s.nick ? { nick: s.nick } : {}),
  };
}
