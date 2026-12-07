import { holds, names, tailLines } from "./fs.ts";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

export type GeminiSession = { session: string; file: string };

const CLOCK_MS = 2_000;
const FILE = /^session-.*\.jsonl$/;
const SESSION_ID = /"sessionId"\s*:\s*"([A-Za-z0-9_-]{8,})"/;
const SETTLED = new Set(["success", "error", "cancelled", "canceled"]);

export function geminiArgv({ bin, model, prompt }: { bin: string; model?: string; prompt: string }): string[] {
  return [bin, ...(model ? ["-m", model] : []), "-i", prompt];
}

function geminiTmp(env: Env): string {
  return join(env.GEMINI_CLI_HOME || homedir(), ".gemini", "tmp");
}

export function geminiSession(nonce: string, since: number, env: Env = process.env): GeminiSession | null {
  const tmp = geminiTmp(env);
  for (const project of names(tmp)) {
    const chats = join(tmp, project, "chats");
    for (const name of names(chats)) {
      if (!FILE.test(name)) continue;
      const file = join(chats, name);
      const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (at < since - CLOCK_MS || !holds(file, nonce)) continue;
      const id = SESSION_ID.exec(readHead(file))?.[1];
      return { session: id ?? name.replace(/\.jsonl$/, ""), file };
    }
  }
  return null;
}

function readHead(file: string): string {
  try {
    return readFileSync(file, "utf8").slice(0, 4096);
  } catch {
    // Gone between the listing and the read: the file name stands in for its id.
    return "";
  }
}

function recordOf(line: string): { type: string; open: boolean } | null {
  try {
    const r: unknown = JSON.parse(line);
    if (typeof r !== "object" || r === null || !("type" in r) || typeof r.type !== "string") return null;
    const calls = "toolCalls" in r && Array.isArray(r.toolCalls) ? (r.toolCalls as unknown[]) : [];
    const open = calls.some((c) => typeof c !== "object" || c === null || !("status" in c) || typeof c.status !== "string" || !SETTLED.has(c.status));
    return { type: r.type, open };
  } catch {
    // A line cut by the tail's start, or one still being written.
    return null;
  }
}

export function geminiIdle(file: string): { idle: boolean; since: number | null } {
  const since = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;
  for (const line of tailLines(file).reverse()) {
    const r = recordOf(line);
    if (!r) continue;
    if (r.type === "gemini") return { idle: !r.open, since };
    if (r.type === "user") return { idle: false, since };
  }
  return { idle: false, since };
}
