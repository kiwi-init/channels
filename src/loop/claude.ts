import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Permission } from "@kiwi/core/launch-options.ts";

type Env = Record<string, string | undefined>;

export interface ClaudeStart {
  bin: string;
  model?: string;
  effort?: string;
  permission?: Permission;
  context?: number;
  tools?: string;
  resume?: string;
  prompt: string;
}

const CLAUDE_1M = 1_000_000;

const CLAUDE_MODES: Record<Permission, string | null> = { default: null, "accept-edits": "acceptEdits", plan: "plan", bypass: "bypassPermissions" };

export type ClaudeStatus = "busy" | "idle" | "shell" | "waiting";

export type ClaudeSession = { sessionId: string; idle: boolean; status: ClaudeStatus | null; since: number | null };

const STATUSES: readonly ClaudeStatus[] = ["busy", "idle", "shell", "waiting"];

export const claudeMode = (permission: Permission | undefined): string | null => (permission ? CLAUDE_MODES[permission] : null);

export function claudeArgv({ bin, model, effort, permission, context, tools, resume, prompt }: ClaudeStart): string[] {
  const id = model && context === CLAUDE_1M ? `${model}[1m]` : model;
  const mode = claudeMode(permission);
  return [
    bin,
    ...(resume ? ["--resume", resume] : []),
    ...(id ? ["--model", id] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(mode ? ["--permission-mode", mode] : []),
    ...(tools ? ["--allowedTools", tools] : []),
    "--",
    prompt,
  ];
}

function claudeDir(env: Env): string {
  return env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

export function claudeSession(pid: number, env: Env = process.env): ClaudeSession | null {
  const file = join(claudeDir(env), "sessions", `${pid}.json`);
  if (!existsSync(file)) return null;
  try {
    const r: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof r !== "object" || r === null || !("sessionId" in r) || typeof r.sessionId !== "string" || !r.sessionId) return null;
    const status = "status" in r && typeof r.status === "string" ? r.status : "";
    const since = "statusUpdatedAt" in r && typeof r.statusUpdatedAt === "number" ? r.statusUpdatedAt : null;
    return { sessionId: r.sessionId, idle: status === "idle", status: STATUSES.find((k) => k === status) ?? null, since };
  } catch {
    // Claude Code rewrites the file in place; a half-written one reads as not there yet.
    return null;
  }
}

const SESSION_ID = /^[\w-]{1,128}$/;

function claudeTranscripts(sessionId: string, env: Env): { file: string; mtime: number; size: number }[] {
  if (!SESSION_ID.test(sessionId)) return [];
  const projects = join(claudeDir(env), "projects");
  try {
    return readdirSync(projects).flatMap((project) => {
      const file = join(projects, project, `${sessionId}.jsonl`);
      if (!existsSync(file)) return [];
      const st = statSync(file);
      return [{ file, mtime: st.mtimeMs, size: st.size }];
    });
  } catch {
    // No projects folder, or a transcript gone between listing and reading: Claude Code has kept none here.
    return [];
  }
}

const latest = (sessionId: string, env: Env) => claudeTranscripts(sessionId, env).reduce<{ file: string; mtime: number; size: number } | null>((a, b) => (!a || b.mtime > a.mtime ? b : a), null);

export function claudeTranscriptAt(sessionId: string, env: Env = process.env): number | null {
  return latest(sessionId, env)?.mtime ?? null;
}

export function claudeTranscriptSize(sessionId: string, env: Env = process.env): number {
  return latest(sessionId, env)?.size ?? 0;
}

export type ClaudeAnswer = { kind: "none" } | { kind: "begun" } | { kind: "answered" } | { kind: "interrupted" } | { kind: "error"; line: string };

const INTERRUPTED = "[Request interrupted by user";

const ERROR_LINE_MAX = 300;

function entryText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: unknown) => (typeof c === "object" && c !== null && "type" in c && c.type === "text" && "text" in c && typeof c.text === "string" ? c.text : "")).join("\n");
}

const PROMPT_ENTRIES: ReadonlySet<unknown> = new Set(["user", "api-request-blob"]);

const SYNTHETIC_MODEL = "<synthetic>";

function messageOf(e: object): { text: string; model: unknown } {
  if (!("message" in e) || typeof e.message !== "object" || e.message === null) return { text: "", model: undefined };
  return { text: "content" in e.message ? entryText(e.message.content) : "", model: "model" in e.message ? e.message.model : undefined };
}

function holdsPrompt(e: object & { type: unknown }, prompt: string): boolean {
  if (e.type === "last-prompt") return "lastPrompt" in e && typeof e.lastPrompt === "string" && e.lastPrompt.includes(prompt);
  return PROMPT_ENTRIES.has(e.type) && messageOf(e).text.includes(prompt);
}

export function answerIn(lines: string, prompt: string): ClaudeAnswer {
  let begun = false;
  for (const line of lines.split("\n")) {
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      // A torn last line, or a blank one: Claude Code is still writing; the next read sees it whole.
      continue;
    }
    if (typeof e !== "object" || e === null || !("type" in e)) continue;
    if (!begun) {
      begun = holdsPrompt(e, prompt);
      continue;
    }
    const { text, model } = messageOf(e);
    if (e.type === "user" && text.startsWith(INTERRUPTED)) return { kind: "interrupted" };
    if (e.type !== "assistant") continue;
    if ("isApiErrorMessage" in e && e.isApiErrorMessage === true) return { kind: "error", line: (text.split("\n")[0] ?? "").trim().slice(0, ERROR_LINE_MAX) || "an API error with no text" };
    if (model !== SYNTHETIC_MODEL) return { kind: "answered" };
  }
  return begun ? { kind: "begun" } : { kind: "none" };
}

export function claudeAnswer(sessionId: string, from: number, prompt: string, env: Env = process.env): ClaudeAnswer {
  const found = latest(sessionId, env);
  if (!found || found.size <= from) return { kind: "none" };
  let fd: number | null = null;
  try {
    fd = openSync(found.file, "r");
    const buf = Buffer.alloc(found.size - from);
    readSync(fd, buf, 0, buf.length, from);
    return answerIn(buf.toString("utf8"), prompt);
  } catch {
    // The transcript went away or was rotated between the stat and the read: nothing seen this time.
    return { kind: "none" };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function claudeTranscript(sessionId: string, env: Env = process.env): boolean {
  return claudeTranscriptAt(sessionId, env) !== null;
}
