import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { SOURCE_HOOKS_ENV } from "../src/hooks/source-hooks.ts";

export const HARNESS_HOMES = {
  KIWI_CODEX_DIR: "codex",
  CODEX_HOME: "codex-home",
  KIWI_GEMINI_DIR: "gemini",
  KIWI_CURSOR_DIR: "cursor",
  KIWI_GROK_DIR: "grok",
  KIWI_KIMI_DIR: "kimi",
  KIWI_PI_DIR: "pi",
  KIWI_MIMO_DIR: "mimo",
  KIWI_ZCODE_DIR: "zcode",
  KIWI_AGY_DIR: "agy",
  CLAUDE_CONFIG_DIR: "claude",
  KIWI_TMUX_CONF: "tmux/tmux.conf",
  TMUX_TMPDIR: "tmux",
} as const;

export const HARNESS_SESSION = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PID",
  "AI_AGENT",
  "CLAUDE_CODE_EXECPATH",
  "CODEX_THREAD_ID",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "CURSOR_CONVERSATION_ID",
  "GROK_SESSION_ID",
  "OPENCODE_SESSION_ID",
  "PI_CODING_AGENT",
  "KIWI_PI_PID",
  "KIWI_PI_SESSION",
  "KIWI_LAUNCH",
  "KIWI_HARNESS",
  "MIMOCODE",
  "MIMOCODE_PID",
  "MIMOCODE_SESSION_ID",
  "ZCODE_RUNTIME_ENV",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "TMUX",
  "TMUX_PANE",
] as const;

export function harnessHomesIn(root: string): Record<string, string> {
  const homes = Object.fromEntries(Object.entries(HARNESS_HOMES).map(([key, sub]) => [key, join(root, sub)]));
  for (const [key, path] of Object.entries(homes)) mkdirSync(key === "KIWI_TMUX_CONF" ? dirname(path) : path, { recursive: true });
  return homes;
}

export function isolatedHarnessEnv(caller: Record<string, string | undefined>, root: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...caller, ...harnessHomesIn(root), KIWI_NO_HOOKS: "1" };
  for (const key of HARNESS_SESSION) delete env[key];
  delete env[SOURCE_HOOKS_ENV];
  return env;
}

function walk(path: string, into: Record<string, string | null>): void {
  if (!existsSync(path)) {
    into[path] = null;
    return;
  }
  if (!statSync(path).isDirectory()) {
    into[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
    return;
  }
  for (const name of readdirSync(path).sort()) walk(join(path, name), into);
}

export function snapshotHomes(env: Record<string, string | undefined>): Record<string, string | null> {
  const into: Record<string, string | null> = {};
  for (const key of Object.keys(HARNESS_HOMES)) {
    const root = env[key];
    if (root) walk(root, into);
  }
  return into;
}

export function changedHomes(before: Record<string, string | null>, after: Record<string, string | null>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]).sort();
}
