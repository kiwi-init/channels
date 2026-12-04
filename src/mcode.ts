import { Database } from "bun:sqlite";
import { readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { procArgs } from "./ancestry.ts";
import { tmuxNow } from "./loop/tmux.ts";
import { processStart } from "./pid.ts";
import type { TmuxPlace } from "./tmux-pane.ts";

const SESSION = /^mvs_[a-f0-9]{32}$/;
const SESSION_LOG = /^(.*)\/v2\/observability\/logs\/sessions\/(mvs_[a-f0-9]{32})\/runtime-[^/]+\.log$/;

export interface McodeSession {
  id: string;
  dataDir: string;
}

type Env = Record<string, string | undefined>;

export function mcodeDataDir(env: Env): string {
  const profile = env.MAVIS_PROFILE?.trim();
  return env.MINIMAX_DATA_DIR?.trim() || env.MAVIS_DATA_DIR?.trim() || join(env.HOME || homedir(), profile && /^[\w-]+$/.test(profile) ? `.minimax-${profile}` : ".minimax");
}

export function mcodeSessionOf(pid: number): McodeSession | null {
  if (process.platform !== "linux") return null;
  try {
    const dir = `/proc/${pid}/fd`;
    let found: McodeSession | null = null;
    for (const file of readdirSync(dir)) {
      let target: string;
      try {
        target = readlinkSync(join(dir, file));
      } catch {
        // A descriptor closed while the process was running.
        continue;
      }
      const match = SESSION_LOG.exec(target);
      if (!match?.[1] || !match[2]) continue;
      const [, dataDir, id] = match;
      if (found && (found.id !== id || found.dataDir !== dataDir)) return null;
      found = { id, dataDir };
    }
    return found;
  } catch {
    return null;
  }
}

export function boundMcodeSession(pid: number | undefined, started: string | undefined, restored?: { session: McodeSession; tmux: TmuxPlace }): McodeSession | null {
  if (!pid || !started || processStart(pid) !== started) return null;
  const session = mcodeSessionOf(pid) ?? (restored && resumedMcodePane(pid, restored.session, restored.tmux) ? restored.session : null);
  return session && processStart(pid) === started ? session : null;
}

type Saved = { transcript: string; workspace: string; title: string | null; status: string; updatedAt: number };

export function savedMcodeSession({ id, dataDir }: McodeSession): Saved | null {
  if (!SESSION.test(id) || !isAbsolute(dataDir)) return null;
  try {
    using db = new Database(join(dataDir, "v2", "sqlite", "runtime-state.sqlite"), { readonly: true });
    const row: unknown = db.query("SELECT workspace_dir, history_relative_dir, title, status, updated_at_ms FROM local_runtime_sessions WHERE session_id = ? AND archived = 0").get(id);
    if (!row || typeof row !== "object" || !("workspace_dir" in row) || !("history_relative_dir" in row) || !("title" in row) || !("status" in row) || !("updated_at_ms" in row)) return null;
    const { workspace_dir: workspace, history_relative_dir: history, status, updated_at_ms: updatedAt } = row;
    if (typeof workspace !== "string" || typeof history !== "string" || typeof status !== "string" || typeof updatedAt !== "number") return null;
    const sessions = realpathSync(join(dataDir, "v2", "sessions"));
    const transcript = realpathSync(join(sessions, history, "messages.jsonl"));
    const relativePath = relative(sessions, transcript);
    if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath) || !statSync(transcript).isFile()) return null;
    return { transcript, workspace, title: typeof row.title === "string" ? row.title : null, status, updatedAt };
  } catch {
    return null;
  }
}

export function mcodePaneTitle(session: McodeSession, saved: Saved): string {
  const title = saved.title?.trim();
  const label = title && title.toLowerCase() !== "new session" ? title : `${basename(saved.workspace)} (${session.id.slice(0, 8)})`;
  return `Ready | ${label} | MCode`;
}

function resumedMcodePane(pid: number, session: McodeSession, pane: TmuxPlace): boolean {
  const args = procArgs(pid);
  if (!args?.some((arg, i) => arg === "--session" && args[i + 1] === session.id)) return false;
  const saved = savedMcodeSession(session);
  if (!saved) return false;
  return tmuxNow(pane.socket, ["display-message", "-p", "-t", pane.pane, "#{pane_title}"])?.trim() === mcodePaneTitle(session, saved);
}
