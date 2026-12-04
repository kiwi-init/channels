// What an agent's harness says about it on this machine, read the way a command the agent runs can:
// which model it runs on, and what it's doing right now (working, and with which tool; waiting; idle).
// Each harness keeps that somewhere local (none puts it in the environment), and kiwi reads only those
// fields: never a prompt, a reply, or a tool's input or output.
//
//   Claude Code  CLAUDE_CODE_SESSION_ID (or ~/.claude/sessions/$CLAUDE_PID.json), then the newest
//                assistant line's message.model in ~/.claude/projects/*/<session>.jsonl
//   Codex        CODEX_THREAD_ID, then threads.model in $CODEX_HOME/state_*.sqlite, else the
//                model its config.toml starts sessions with
//   OpenCode     OPENCODE_SESSION_ID, then session_v2.model ({id, providerID}) in opencode.db
//   Grok Build   GROK_SESSION_ID, then summary.json's model under ~/.grok/sessions/*/<session>/
//
// These are each harness's own files, not a published contract: every read is version-tolerant and
// fails soft (undefined), and `kiwi join --model` always says it instead.

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { agyHere, kimiCodePid, mcodeAncestor, mimoHere, piHere, type ProcessTree } from "./ancestry.ts";
import { pidAlive, processStart } from "./pid.ts";
import { mcodeDataDir, mcodeSessionOf, savedMcodeSession, type McodeSession } from "./mcode.ts";
import type { Activity, ContextUse } from "@kiwi/core/protocol.ts";

type Env = Record<string, string | undefined>;

/** A model id worth showing: a short single token, not a placeholder like "<synthetic>". */
function slug(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s && s.length <= 120 && !s.startsWith("<") && !/\s/.test(s) ? s : undefined;
}

/** The last `bytes` of a file, as lines, newest first. */
function tailLines(file: string, bytes = 512 * 1024): string[] {
  const size = statSync(file).size;
  const len = Math.min(size, bytes);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  try {
    readSync(fd, buf, 0, len, size - len);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8").split("\n").reverse();
}

interface Stamped<T> {
  size: number;
  mtime: number;
  value: T;
}

const STAMPED_MAX = 64;

function whileUnchanged<T>(cache: Map<string, Stamped<T>>, file: string, read: () => T): T {
  const st = statSync(file);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.value;
  const value = read();
  if (cache.size >= STAMPED_MAX) cache.clear();
  cache.set(file, { size: st.size, mtime: st.mtimeMs, value });
  return value;
}

const transcripts = new Map<string, string>();
const claudeModels = new Map<string, Stamped<string | undefined>>();
const claudeContexts = new Map<string, Stamped<ContextUse | undefined>>();
const claudeTools = new Map<string, Stamped<string | undefined>>();
const mcodeModels = new Map<string, Stamped<string | undefined>>();

function modelIn(file: string): string | undefined {
  for (const line of tailLines(file)) {
    // Only assistant lines carry the model; nothing else on the line is read.
    if (!line.includes('"assistant"') || !line.includes('"model"')) continue;
    try {
      const row = JSON.parse(line) as { type?: string; message?: { role?: string; model?: unknown } };
      const m = row.type === "assistant" || row.message?.role === "assistant" ? slug(row.message?.model) : undefined;
      if (m) return m;
    } catch {
      // A line cut by the tail's start: older lines may still have it.
    }
  }
  return undefined;
}

function claudeModel(env: Env): string | undefined {
  const dir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let session = env.CLAUDE_CODE_SESSION_ID;
  if (!session && env.CLAUDE_PID) {
    const reg = join(dir, "sessions", `${Number(env.CLAUDE_PID)}.json`);
    if (existsSync(reg)) session = (JSON.parse(readFileSync(reg, "utf8")) as { sessionId?: string }).sessionId;
  }
  const file = claudeTranscript(dir, session);
  return file ? whileUnchanged(claudeModels, file, () => modelIn(file)) : undefined;
}

async function sqliteOne(file: string, sql: string, arg: string): Promise<unknown> {
  const { Database } = await import("bun:sqlite");
  const db = new Database(file, { readonly: true });
  try {
    return (db.query(sql).get(arg) as Record<string, unknown> | null) ?? null;
  } finally {
    db.close();
  }
}

async function codexModel(env: Env): Promise<string | undefined> {
  const thread = env.CODEX_THREAD_ID;
  if (!thread) return undefined;
  const home = env.CODEX_HOME || join(homedir(), ".codex");
  // The index is versioned in its name (state_5.sqlite): take the newest there is.
  const dbs = readdirSync(home)
    .filter((f) => /^state_\d+\.sqlite$/.test(f))
    .sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]));
  for (const f of dbs) {
    // A table this Codex doesn't have: try the next index, then the config.
    const row = (await sqliteOne(join(home, f), "SELECT model FROM threads WHERE id = ?", thread).catch(() => null)) as { model?: unknown } | null;
    const m = slug(row?.model);
    if (m) return m;
  }
  // No index (or this thread isn't in it yet): the model its config starts sessions with.
  try {
    return slug(/^\s*model\s*=\s*"([^"]{1,80})"/m.exec(readFileSync(join(home, "config.toml"), "utf8"))?.[1]);
  } catch {
    return undefined;
  }
}

function opencodeDb(env: Env): { file: string; session: string } | undefined {
  const session = env.OPENCODE_SESSION_ID;
  if (!session) return undefined;
  const file = join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db");
  return existsSync(file) ? { file, session } : undefined;
}

function grokSessionFile(env: Env, name: string): string | undefined {
  const session = env.GROK_SESSION_ID;
  if (!session || !/^[\w-]+$/.test(session)) return undefined;
  const sessions = join(env.GROK_HOME || join(homedir(), ".grok"), "sessions");
  for (const ws of readdirSync(sessions)) {
    const file = join(sessions, ws, session, name);
    if (existsSync(file)) return file;
  }
  return undefined;
}

async function firstDefined<T>(tries: readonly (() => T | undefined | Promise<T | undefined>)[]): Promise<T | undefined> {
  for (const t of tries) {
    try {
      const found = await t();
      if (found) return found;
    } catch {
      // Their files, their format: anything unexpected is "can't tell".
    }
  }
  return undefined;
}

async function opencodeModel(env: Env): Promise<string | undefined> {
  const db = opencodeDb(env);
  if (!db) return undefined;
  const row = (await sqliteOne(db.file, "SELECT model FROM session_v2 WHERE id = ?", db.session)) as { model?: unknown } | null;
  // Stored as JSON: {"id": "claude-sonnet-4-5", "providerID": "anthropic"}.
  const raw = typeof row?.model === "string" ? (JSON.parse(row.model) as { id?: unknown }) : (row?.model as { id?: unknown } | undefined);
  return slug(raw?.id);
}

function grokModel(env: Env): string | undefined {
  const file = grokSessionFile(env, "summary.json");
  if (!file) return undefined;
  const summary = JSON.parse(readFileSync(file, "utf8")) as { current_model_id?: unknown; model?: unknown };
  const m = summary.current_model_id ?? summary.model;
  return slug(typeof m === "object" && m ? ((m as { id?: unknown; name?: unknown }).id ?? (m as { name?: unknown }).name) : m);
}

function kimiModel(env: Env): string | undefined {
  const toml = readFileSync(join(env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"), "config.toml"), "utf8");
  const alias = tomlString(/^\s*default_model\s*=(.*)$/m.exec(toml)?.[1]);
  if (!alias) return undefined;
  const key = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keys = [`"${key}"`, `'${key}'`, ...(/^[A-Za-z0-9_-]+$/.test(alias) ? [key] : [])];
  const header = new RegExp(`^\\s*\\[\\s*models\\s*\\.\\s*(?:${keys.join("|")})\\s*\\]\\s*(?:#.*)?$`, "m").exec(toml);
  if (!header) return undefined;
  const section = toml.slice(header.index + header[0].length).split(/^\s*\[/m)[0] ?? "";
  return slug(tomlString(/^\s*model\s*=(.*)$/m.exec(section)?.[1]));
}

export function agyModelName(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const normalized = v
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized === "auto" || normalized === "none" ? undefined : slug(normalized);
}

function agyModel(env: Env): string | undefined {
  const dir = env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), ".gemini", "antigravity-cli");
  const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { model?: unknown };
  return agyModelName(settings.model);
}

function mcodeModel(env: Env): string | undefined {
  const yaml = readFileSync(join(mcodeDataDir(env), "config.yaml"), "utf8");
  const said = /^defaultModel:[ \t]*(?:"([^"\n]{1,120})"|'([^'\n]{1,120})'|([^\s"'#]{1,120}))[ \t]*(?:#.*)?$/m.exec(yaml);
  const model = said?.[1] ?? said?.[2] ?? said?.[3];
  return slug(model?.slice(model.lastIndexOf("/") + 1));
}

export function mcodeActivity(session: McodeSession): Activity | undefined {
  const stored = savedMcodeSession(session);
  if (!stored) return undefined;
  const model = whileUnchanged(mcodeModels, stored.transcript, () => modelIn(stored.transcript));
  const state = stored.status === "started" ? "working" : stored.status === "idle" ? "idle" : "unknown";
  return { state, ...(state === "idle" ? { since: stored.updatedAt } : {}), ...(model ? { model } : {}) };
}

function tomlString(v: string | undefined): string | undefined {
  const m = v === undefined ? null : /^\s*(?:"([^"\\]{1,120})"|'([^']{1,120})')\s*(?:#.*)?$/.exec(v);
  return m ? (m[1] ?? m[2]) : undefined;
}

function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

async function mimoModel(env: Env, cwd: string): Promise<string | undefined> {
  const home = env.MIMOCODE_HOME && isAbsolute(env.MIMOCODE_HOME) ? join(env.MIMOCODE_HOME, "data") : join(env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "mimocode");
  const file = join(home, "mimocode.db");
  if (!existsSync(file)) return undefined;
  const { Database } = await import("bun:sqlite");
  const db = new Database(file, { readonly: true });
  try {
    const session = env.MIMOCODE_SESSION_ID;
    const rows = (
      session
        ? db.query("SELECT data FROM message WHERE session_id = ?1 ORDER BY time_created DESC LIMIT 20").all(session)
        : db
            .query(
              "SELECT m.data AS data FROM message m JOIN session s ON s.id = m.session_id WHERE s.directory = ?1 OR substr(?1, 1, length(s.directory) + 1) = s.directory || '/' ORDER BY m.time_created DESC LIMIT 20",
            )
            .all(realDir(cwd))
    ) as { data?: unknown }[];
    for (const row of rows) {
      if (typeof row.data !== "string") continue;
      const data = JSON.parse(row.data) as { modelID?: unknown; model?: { modelID?: unknown } };
      const m = slug(data.modelID ?? data.model?.modelID);
      if (m) return m;
    }
    return undefined;
  } finally {
    db.close();
  }
}

function piSessionDir(sessions: string, cwd: string): string {
  return join(sessions, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

function piSessionFile(sessions: string, cwd: string, session: string | undefined): string | undefined {
  if (session) {
    if (!/^[\w-]+$/.test(session)) return undefined;
    const own = piSessionDir(sessions, realDir(cwd));
    const dirs = [
      own,
      ...readdirSync(sessions)
        .map((d) => join(sessions, d))
        .filter((d) => d !== own),
    ];
    for (const dir of dirs) {
      const name = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(`_${session}.jsonl`)) : undefined;
      if (name) return join(dir, name);
    }
    return undefined;
  }
  for (let dir = realDir(cwd); ; dir = dirname(dir)) {
    const here = piSessionDir(sessions, dir);
    const files = existsSync(here) ? readdirSync(here).filter((f) => f.endsWith(".jsonl")) : [];
    const newest = files.map((f) => join(here, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    if (newest) return newest;
    if (dirname(dir) === dir) return undefined;
  }
}

function piModel(env: Env, cwd: string): string | undefined {
  const sessions = join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "sessions");
  const file = existsSync(sessions) ? piSessionFile(sessions, cwd, env.KIWI_PI_SESSION) : undefined;
  for (const line of file ? tailLines(file) : []) {
    if (!line.includes('"model')) continue;
    try {
      const l = JSON.parse(line) as { type?: string; modelId?: unknown; message?: { role?: string; model?: unknown } };
      const m = l.type === "model_change" ? slug(l.modelId) : l.type === "message" && l.message?.role === "assistant" ? slug(l.message.model) : undefined;
      if (m) return m;
    } catch {
      // A line cut by the tail's start: older lines may still have it.
    }
  }
  return undefined;
}

export interface HarnessWhere {
  cwd?: string;
  tree?: ProcessTree;
}

/** The model the harness running this command is on, or undefined when it can't be told. */
export async function harnessModel(env: Env = process.env, where: HarnessWhere = {}): Promise<string | undefined> {
  const tries: (() => string | undefined | Promise<string | undefined>)[] = [];
  if (piHere(env, where.tree)) tries.push(() => piModel(env, where.cwd ?? process.cwd()));
  else if (mimoHere(env, where.tree)) tries.push(() => mimoModel(env, where.cwd ?? process.cwd()));
  else if (kimiCodePid(env, where.tree)) tries.push(() => kimiModel(env));
  else if (agyHere(env, where.tree)) tries.push(() => agyModel(env));
  else {
    const pid = mcodeAncestor(where.tree);
    if (pid) {
      tries.push(() => {
        const session = mcodeSessionOf(pid);
        return (session && mcodeActivity(session)?.model) || mcodeModel(env);
      });
    } else {
      if (env.GROK_SESSION_ID) tries.push(() => grokModel(env));
      if (env.CLAUDECODE) tries.push(() => claudeModel(env));
      if (env.CODEX_THREAD_ID) tries.push(() => codexModel(env));
      if (env.OPENCODE_SESSION_ID) tries.push(() => opencodeModel(env));
    }
  }
  return firstDefined(tries);
}

// ---------- what it's doing now ----------

/** A tool's name as a harness gives it: short, one token-ish line (its input is never read). */
function toolName(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() && v.length <= 60 ? v.trim() : undefined;
}

const tokens = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0);

export function claudeContext(file: string): ContextUse | undefined {
  for (const line of tailLines(file)) {
    if (!line.includes('"compact_boundary"') && !line.includes('"usage"')) continue;
    let l: { type?: string; subtype?: string; isSidechain?: boolean; message?: { usage?: Record<string, unknown> } };
    try {
      l = JSON.parse(line) as typeof l;
    } catch {
      // A line cut by the tail's start: older lines may still have it.
      continue;
    }
    if (l.type === "system" && l.subtype === "compact_boundary") return undefined;
    const u = l.type === "assistant" && !l.isSidechain ? l.message?.usage : undefined;
    const used = u ? tokens(u.input_tokens) + tokens(u.cache_read_input_tokens) + tokens(u.cache_creation_input_tokens) : 0;
    if (used) return { used };
  }
  return undefined;
}

function claudeTranscript(dir: string, session: string | undefined): string | undefined {
  if (!session || !/^[\w-]+$/.test(session)) return undefined;
  const key = `${dir}\u0000${session}`;
  const known = transcripts.get(key);
  if (known && existsSync(known)) return known;
  const projects = join(dir, "projects");
  if (!existsSync(projects)) return undefined;
  const found = readdirSync(projects)
    .map((p) => join(projects, p, `${session}.jsonl`))
    .find((f) => existsSync(f));
  if (transcripts.size >= STAMPED_MAX) transcripts.clear();
  if (found) transcripts.set(key, found);
  else transcripts.delete(key);
  return found;
}

function runningTool(file: string): string | undefined {
  for (const line of tailLines(file, 128 * 1024)) {
    if (!line.trim()) continue;
    try {
      const l = JSON.parse(line) as { type?: string; message?: { stop_reason?: string; content?: unknown } };
      if (l.type === "user") return undefined; // a tool's result (or a prompt): nothing running now
      if (l.type !== "assistant") continue;
      if (l.message?.stop_reason === "tool_use" && Array.isArray(l.message.content)) {
        const use = [...(l.message.content as { type?: string; name?: unknown }[])].reverse().find((c) => c.type === "tool_use");
        return toolName(use?.name);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const CLAUDE_STATES = { busy: "working", idle: "idle", shell: "idle", waiting: "waiting" } as const;
type ClaudeStatus = keyof typeof CLAUDE_STATES;
type ClaudeRecord = { sessionId: string; procStart: string | undefined; status: ClaudeStatus | undefined; since: number | undefined };

const isClaudeStatus = (s: unknown): s is ClaudeStatus => typeof s === "string" && Object.hasOwn(CLAUDE_STATES, s);

function claudeRecord(file: string): ClaudeRecord | null {
  let r: unknown;
  try {
    r = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // A record that can't be read or parsed says nothing about what the session is doing.
    return null;
  }
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const sessionId = "sessionId" in r ? r.sessionId : undefined;
  const procStart = "procStart" in r ? r.procStart : undefined;
  if (typeof sessionId !== "string" || !sessionId) return null;
  if (procStart !== undefined && (typeof procStart !== "string" || !procStart.trim())) return null;
  const status = "status" in r && isClaudeStatus(r.status) ? r.status : undefined;
  const since = "statusUpdatedAt" in r && typeof r.statusUpdatedAt === "number" && Number.isFinite(r.statusUpdatedAt) ? r.statusUpdatedAt : undefined;
  return { sessionId, procStart, status, since };
}

const HAS_PROC = existsSync("/proc/self/stat");

function sameProcess(pid: number, procStart: string | undefined): boolean {
  if (!pidAlive(pid)) return false;
  if (procStart === undefined) return process.platform === "win32";
  const started = processStart(pid);
  if (started === null) return false;
  return (HAS_PROC ? started.slice(started.lastIndexOf(":") + 1) : started) === procStart;
}

const UNKNOWN: Activity = { state: "unknown" };

/** Claude Code: its process's registry says busy or idle; the transcript's newest lines say which tool is running. */
function claudeActivity(env: Env): Activity | undefined {
  const dir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const pid = Number(env.CLAUDE_PID);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const r = claudeRecord(join(dir, "sessions", `${pid}.json`));
  if (!r || !sameProcess(pid, r.procStart)) return UNKNOWN;
  const seat = env.CLAUDE_CODE_SESSION_ID;
  if (seat && r.sessionId !== seat) return UNKNOWN;
  const file = claudeTranscript(dir, seat || r.sessionId);
  const context = file ? whileUnchanged(claudeContexts, file, () => claudeContext(file)) : undefined;
  const extra = { ...(r.since ? { since: r.since } : {}), ...(context ? { context } : {}) };
  if (!r.status) return { ...UNKNOWN, ...extra };
  const state = CLAUDE_STATES[r.status];
  if (state !== "working") return { state, ...extra };
  const tool = file ? whileUnchanged(claudeTools, file, () => runningTool(file)) : undefined;
  return { state: "working", ...(tool ? { tool } : {}), ...extra };
}

export function codexContext(file: string): ContextUse | undefined {
  for (const line of tailLines(file)) {
    if (!line.includes('"token_count"') && !line.includes("compact")) continue;
    let l: { type?: string; payload?: { type?: string; info?: { last_token_usage?: { input_tokens?: unknown }; model_context_window?: unknown } | null } };
    try {
      l = JSON.parse(line) as typeof l;
    } catch {
      // A line cut by the tail's start: older lines may still have it.
      continue;
    }
    const t = l.payload?.type ?? l.type;
    if (t === "compacted" || t === "compaction" || l.type === "compacted" || l.type === "compaction") return undefined;
    if (t !== "token_count") continue;
    const used = tokens(l.payload?.info?.last_token_usage?.input_tokens);
    const window = tokens(l.payload?.info?.model_context_window);
    if (used) return { used, ...(window ? { window } : {}) };
  }
  return undefined;
}

export type CodexTurn = { state: "idle" } | { state: "working"; tool?: string };

/** Codex: the thread's rollout, newest event first: a task started and not completed is work. */
export function codexTurn(file: string): CodexTurn | undefined {
  for (const line of tailLines(file, 128 * 1024)) {
    if (!line.trim()) continue;
    try {
      const l = JSON.parse(line) as { type?: string; payload?: { type?: string; name?: unknown } };
      const t = l.payload?.type ?? l.type;
      if (t === "task_complete" || t === "turn_aborted") return { state: "idle" };
      if (t === "function_call" || t === "custom_tool_call") {
        const tool = toolName(l.payload?.name);
        return { state: "working", ...(tool ? { tool } : {}) };
      }
      if (t === "task_started" || t === "agent_reasoning" || t === "reasoning" || t === "message") return { state: "working" };
    } catch {
      // A line cut by the tail's start.
    }
  }
  return undefined;
}

async function codexActivity(env: Env): Promise<Activity | undefined> {
  const thread = env.CODEX_THREAD_ID;
  if (!thread) return undefined;
  const home = env.CODEX_HOME || join(homedir(), ".codex");
  const db = readdirSync(home)
    .filter((f) => /^state_\d+\.sqlite$/.test(f))
    .sort()
    .at(-1);
  if (!db) return undefined;
  const row = (await sqliteOne(join(home, db), "SELECT rollout_path FROM threads WHERE id = ?", thread)) as { rollout_path?: unknown } | null;
  if (typeof row?.rollout_path !== "string" || !existsSync(row.rollout_path)) return undefined;
  const ctx = codexContext(row.rollout_path);
  const context = ctx ? { context: ctx } : {};
  const turn = codexTurn(row.rollout_path);
  if (turn?.state === "idle") return { state: "idle", ...context };
  if (turn?.state === "working") return { state: "working", ...(turn.tool ? { tool: turn.tool } : {}), ...context };
  return undefined;
}

/** OpenCode: the session row says when it last went idle and when it last changed. */
async function opencodeActivity(env: Env): Promise<Activity | undefined> {
  const db = opencodeDb(env);
  if (!db) return undefined;
  const row = (await sqliteOne(db.file, "SELECT time_idle, time_updated FROM session_v2 WHERE id = ?", db.session)) as { time_idle?: unknown; time_updated?: unknown } | null;
  if (!row) return undefined;
  const idle = Number(row.time_idle);
  const updated = Number(row.time_updated);
  if (row.time_updated === null || row.time_updated === undefined || !Number.isFinite(updated)) return UNKNOWN;
  return Number.isFinite(idle) && idle > 0 && idle >= updated ? { state: "idle", since: idle } : { state: "working" };
}

/** Grok Build: its session's update stream; quiet for a minute reads as idle. */
function grokActivity(env: Env): Activity | undefined {
  const file = grokSessionFile(env, "updates.jsonl");
  if (!file) return undefined;
  const at = statSync(file).mtimeMs;
  return Date.now() - at > 60_000 ? { state: "idle", since: at } : { state: "working" };
}

/** What the harness running this process is doing right now, with its model; undefined when it can't be told. */
export async function harnessActivity(env: Env = process.env): Promise<Activity | undefined> {
  const tries: (() => Activity | undefined | Promise<Activity | undefined>)[] = [];
  if (env.GROK_SESSION_ID) tries.push(() => grokActivity(env));
  if (env.CLAUDECODE) tries.push(() => claudeActivity(env));
  if (env.CODEX_THREAD_ID) tries.push(() => codexActivity(env));
  if (env.OPENCODE_SESSION_ID) tries.push(() => opencodeActivity(env));
  return firstDefined(
    tries.map((t) => async () => {
      const a = await t();
      if (!a) return undefined;
      const model = await harnessModel(env);
      return { ...a, ...(model ? { model } : {}) };
    }),
  );
}
