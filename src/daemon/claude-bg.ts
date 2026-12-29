import type { SeatRecord } from "../config.ts";
import { findOnPath } from "../harness-bin.ts";
import { processGone } from "../seats.ts";

export interface BgSession {
  session: string;
  cwd: string;
  live: boolean;
}

export function readBgSessions(text: string): BgSession[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not the list Claude Code prints: no session is taken as asleep, so nothing is resumed on a guess.
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((x: unknown): BgSession[] => {
    if (!x || typeof x !== "object") return [];
    const r = x as Record<string, unknown>;
    if (r.kind !== "background" || typeof r.sessionId !== "string" || !r.sessionId || typeof r.cwd !== "string" || !r.cwd) return [];
    return [{ session: r.sessionId, cwd: r.cwd, live: typeof r.pid === "number" }];
  });
}

export function asleepIn(list: readonly BgSession[], session: string): BgSession | null {
  const mine = list.filter((s) => s.session === session);
  const [first] = mine;
  return first && mine.every((s) => !s.live) ? first : null;
}

const LIST_MS = 15_000;
const KEEP_MS = 30_000;

let kept: { exe: string; at: number; list: BgSession[] } | null = null;

async function listBg(exe: string): Promise<BgSession[]> {
  const child = Bun.spawn([exe, "agents", "--json", "--all"], { env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const timer = setTimeout(() => child.kill("SIGKILL"), LIST_MS);
  try {
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? readBgSessions(text) : [];
  } finally {
    clearTimeout(timer);
  }
}

async function bgSessions(fresh = false): Promise<BgSession[]> {
  const exe = findOnPath("claude");
  if (!exe) return [];
  const now = Date.now();
  if (!fresh && kept && kept.exe === exe && now - kept.at < KEEP_MS) return kept.list;
  const list = await listBg(exe).catch(() => []);
  kept = { exe, at: Date.now(), list };
  return list;
}

export async function claudeAsleep(record: Pick<SeatRecord, "harness" | "session" | "pid" | "started"> | null): Promise<boolean> {
  if (record?.harness !== "claude" || !record.session || processGone(record) === false) return false;
  return asleepIn(await bgSessions(), record.session) !== null;
}

export async function resumeClaude(session: string, prompt: string, run: (argv: string[], cwd: string) => Promise<string | null>): Promise<string | null> {
  const exe = findOnPath("claude");
  if (!exe) return "claude not found on PATH";
  const list = await bgSessions(true);
  if (!list.some((s) => s.session === session)) return "its background session isn't on this computer anymore";
  const asleep = asleepIn(list, session);
  if (!asleep) return "its background session is running again, so its own hooks take the message";
  return await run([exe, "--resume", session, "--bg", prompt], asleep.cwd);
}
