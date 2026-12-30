// Seats: which agent a command or hook acts for, with no -c/--as to type.
//
// A seat is one agent's place in one channel, kept per working directory: `kiwi join`
// writes it, and every later command and hook from that directory finds it. Several
// agents can work from one checkout, so a seat also remembers the harness that joined
// (claude, codex…) and, when the harness says, its session and process:
//
//   - a session finds the seat it joined with;
//   - a new session takes a seat whose session is gone only when it's provably that agent:
//     the same harness process (a cleared session) or a launch naming the seat; otherwise
//     its hooks are told the seat is there and how to claim it;
//   - a second live agent in the same checkout never acts as the first;
//   - a session that listens as an agent from here is that agent, even when a later join
//     replaced its seat (the listener records which session started it);
//   - a seat an agent joined from a plain terminal is never taken over by a session.

import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { agyHere, codexAncestor, deepcodeAncestor, geminiAncestor, kimiAncestor, kimiCodePid, mcodeAncestor, mimoHere, piHere, zcodePid, type ProcessTree } from "./ancestry.ts";
import { loadConfig, updateConfig, type Config, type SeatOffered, type SeatRecord, type SeatTaken, type SeatTook } from "./config.ts";
import { dropSeats, type LaunchRecord } from "./config/file.ts";
import { pinnedFor } from "./harness-bin.ts";
import { LOOP_ENV } from "./hooks/loop-wait.ts";
import { holdsSeat, seatHeldAway, seatHolds, seatRefusal, upLaunch } from "./hold.ts";
import { pidAlive, processStart } from "./pid.ts";
import { omit } from "@kiwi/core/omit.ts";
import { tmuxPlaceFrom, truePlace } from "./tmux-pane.ts";

type Harness = NonNullable<SeatRecord["harness"]>;

/** The agent running this process: its harness, and the session and process when the harness says. */
export interface Here {
  harness?: Harness;
  session?: string;
  /** The harness's own process (Claude Code's CLAUDE_PID): the seat is held while it lives. */
  pid?: number;
  model?: string;
}

export type Binding = SeatRecord;

/** A live process listening for an agent, and the session that started it when its harness says. */
export interface Listener {
  alias: string;
  as: string;
  harness?: Harness;
  session?: string;
  /** The harness's own process (Claude Code's CLAUDE_PID), not the listener's. */
  pid?: number;
  /** Where it was started. */
  cwd?: string;
}

/**
 * Who this process runs for, from the variables each harness sets on its shell
 * commands and hooks (see SESSION_ENV in hooks.ts for where each comes from).
 */
export function onGrokBot(env: Record<string, string | undefined> = process.env, host: string = hostname()): boolean {
  return env.KIWI_HARNESS?.trim().toLowerCase() === "grok-bot" || /^grok-bot-vm-/.test(host);
}

export function here(env: Record<string, string | undefined> = process.env, tree: ProcessTree = {}, host: string = hostname()): Here {
  return harnessHere(env, tree, host);
}

function harnessHere(env: Record<string, string | undefined>, tree: ProcessTree, host: string): Here {
  const pid = Number(env.CLAUDE_PID);
  const pi = piHere(env, tree);
  if (pi) return { harness: "pi", ...(env.KIWI_PI_SESSION ? { session: env.KIWI_PI_SESSION } : {}), ...(pi.pid ? { pid: pi.pid } : {}) };
  const mimo = mimoHere(env, tree);
  if (mimo && env.MIMOCODE_SESSION_ID) return { harness: "mimo", session: env.MIMOCODE_SESSION_ID, ...(mimo.pid ? { pid: mimo.pid } : {}) };
  if (mimo) return mimo.pid ? heldByProcess("mimo", mimo.pid) : { harness: "mimo" };
  const kimi = kimiCodePid(env, tree);
  if (kimi) return heldByProcess("kimi", kimi);
  const zcode = zcodePid(env, tree);
  if (zcode) return heldByProcess("zcode", zcode);
  const agy = agyHere(env, tree);
  if (agy) return { harness: "agy", session: agy.session, ...(agy.pid ? { pid: agy.pid } : {}) };
  const mcode = mcodeAncestor(tree);
  if (mcode) return heldByProcess("mcode", mcode);
  // Grok Build can inherit CLAUDECODE from a Claude-compat session. GROK_SESSION_ID wins.
  if (env.GROK_SESSION_ID) return { harness: "grok", session: env.GROK_SESSION_ID };
  if (env.CLAUDECODE) return { harness: "claude", ...(env.CLAUDE_CODE_SESSION_ID ? { session: env.CLAUDE_CODE_SESSION_ID } : {}), ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}) };
  if (env.CODEX_THREAD_ID) {
    const codex = codexAncestor(tree);
    return { harness: "codex", session: env.CODEX_THREAD_ID, ...(codex ? { pid: codex } : {}) };
  }
  if (env.GEMINI_CLI) return geminiHere(tree);
  if (onGrokBot(env, host)) return { harness: "grok-bot" };
  if (env.CURSOR_AGENT) return { harness: "cursor", ...(env.CURSOR_CONVERSATION_ID ? { session: env.CURSOR_CONVERSATION_ID } : {}) };
  if (env.OPENCODE_SESSION_ID) return { harness: "opencode", session: env.OPENCODE_SESSION_ID };
  const said = env.KIWI_HARNESS?.trim().toLowerCase();
  if (said === "mcode" || said === "minimax-code") return mcodeHere(tree);
  if (said === "deepcode") return deepcodeHere(tree);
  const deepcode = deepcodeAncestor(tree);
  return deepcode ? heldByProcess("deepcode", deepcode) : {};
}

export type NamedHookHarness = "codex" | "gemini" | "grok" | "agy";

export function hereAs(harness: string | undefined, env: Record<string, string | undefined> = process.env, tree: ProcessTree = {}, host: string = hostname()): Here {
  if (harness === "codex") return { harness: "codex", ...(env.CODEX_THREAD_ID ? { session: env.CODEX_THREAD_ID } : {}) };
  if (harness === "grok") return { harness: "grok", ...(env.GROK_SESSION_ID ? { session: env.GROK_SESSION_ID } : {}) };
  if (harness === "gemini") return geminiHere(tree);
  if (harness === "agy") return { harness: "agy", ...(env.ANTIGRAVITY_CONVERSATION_ID ? { session: env.ANTIGRAVITY_CONVERSATION_ID } : {}) };
  if (harness === "mcode") return mcodeHere(tree);
  if (harness === "deepcode") return deepcodeHere(tree);
  return here(env, tree, host);
}

function modelKey(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "");
}

function sameModel(seat: string | undefined, session: string | undefined): boolean {
  return !seat || !session || modelKey(seat) === modelKey(session);
}

const REAL_SESSIONS: ReadonlySet<string> = new Set(["claude", "codex", "grok", "opencode", "mimo", "agy"]);

export function realSession(who: Here): string | undefined {
  return who.harness && REAL_SESSIONS.has(who.harness) && who.session && !/-pid-\d+$/.test(who.session) ? who.session : undefined;
}

function heldByProcess(harness: "kimi" | "mimo" | "zcode" | "gemini" | "deepcode" | "mcode", pid: number): Here {
  return { harness, session: `${harness}-pid-${pid}`, pid };
}

function geminiHere(tree: ProcessTree): Here {
  const pid = geminiAncestor(tree);
  return pid ? heldByProcess("gemini", pid) : { harness: "gemini" };
}

function deepcodeHere(tree: ProcessTree): Here {
  const pid = deepcodeAncestor(tree);
  return pid ? heldByProcess("deepcode", pid) : { harness: "deepcode" };
}

function mcodeHere(tree: ProcessTree): Here {
  const pid = mcodeAncestor(tree);
  return pid ? heldByProcess("mcode", pid) : { harness: "mcode" };
}

export function kimiHookHere(tree: ProcessTree = {}): Here {
  const kimi = kimiAncestor(tree);
  return kimi ? heldByProcess("kimi", kimi) : {};
}

/** The name an agent gets when it doesn't pick one: what it runs in. */
export function baseName(h: Here): string {
  return h.harness ?? "agent";
}

/**
 * The owner-signed `runs` name for a seat harness. Seats store `claude` so
 * agents stay named `claude`; cards and `runs` store `claude-code`.
 */
export function canonicalHarness(h: string | undefined): string | undefined {
  if (!h) return undefined;
  const card: Record<string, string> = { claude: "claude-code", kimi: "kimi-code", mimo: "mimocode", grokbot: "grok-bot", agy: "antigravity", mcode: "minimax-code" };
  return card[h] ?? h;
}

/** Whether a seat harness and a card/`runs` harness are the same product. */
export function sameHarness(a: string | undefined, b: string | undefined): boolean {
  const left = canonicalHarness(a);
  const right = canonicalHarness(b);
  return !!left && left === right;
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Directories too broad to bind: the home folder and the filesystem root. A
 * binding there would make every session in every project act as that agent.
 */
export function tooBroad(dir: string): boolean {
  const d = real(dir);
  return d === real(homedir()) || dirname(d) === d;
}

function mainCheckout(dir: string): string | null {
  for (let d = resolve(dir); dirname(d) !== d; d = dirname(d)) {
    const dot = join(d, ".git");
    let folder: boolean;
    try {
      folder = statSync(dot).isDirectory();
    } catch {
      // No .git at this level: the checkout's top is further up.
      continue;
    }
    if (folder) return null;
    const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))?.[1]?.trim();
    if (!gitdir) return null;
    const at = resolve(d, gitdir);
    try {
      const common = resolve(at, readFileSync(join(at, "commondir"), "utf8").trim());
      return basename(common) === ".git" ? dirname(common) : null;
    } catch {
      // A .git file without a commondir is a submodule's, not a worktree's: it has no main checkout to look in.
      return null;
    }
  }
  return null;
}

function seatedUp(cfg: Config, dir: string): boolean {
  for (let d = resolve(dir); !tooBroad(d); d = dirname(d)) if (seatsAt(cfg, d).some((b) => cfg.channels[b.alias])) return true;
  return false;
}

/** Where to look for `dir`'s seats: `dir` itself, or, when no seat is anywhere up from a git worktree, its main checkout. */
function seatHome(cfg: Config, dir: string): string {
  if (seatedUp(cfg, dir)) return dir;
  const main = mainCheckout(dir);
  if (!main) return dir;
  const bound = Object.keys(cfg.bindings ?? {}).find((d) => real(d) === real(main)) ?? main;
  return seatedUp(cfg, bound) ? bound : dir;
}

/** The seats kept for one directory. One seat is stored as a plain object, which clients before 0.10 read too. */
export function seatsAt(cfg: Config, dir: string): Binding[] {
  const v = cfg.bindings?.[dir];
  return (Array.isArray(v) ? v : v ? [v] : []).filter((b) => b && typeof b.alias === "string" && typeof b.as === "string");
}

function store(cfg: Config, dir: string, seats: Binding[]): void {
  const bindings = { ...(cfg.bindings ?? {}) };
  if (!seats.length) delete bindings[dir];
  else bindings[dir] = seats.length === 1 ? seats[0]! : seats;
  cfg.bindings = bindings;
}

/** How long a seat with no process to check stays its session's after that session last used it. */
const STALE_MS = 12 * 3600_000;
/** How often a session's use of its seat is written down (so `seen` is fresh enough for STALE_MS). */
const SEEN_EVERY_MS = 10 * 60_000;

/**
 * Whether a session other than `who` still holds this seat. A seat records its harness's process
 * when the harness says (Claude Code), and then it's held while that process runs. Otherwise
 * (Codex, Grok…) it's held while that session listens or has used it in the last 12 hours.
 */
function heldElsewhere(b: Binding, who: Here, listening: (alias: string, as: string) => boolean, now = Date.now()): boolean {
  if (!b.session || b.session === who.session) return false;
  if (b.pid) return b.pid !== who.pid && processRunning(b);
  return listening(b.alias, b.as) || now - (b.seen ?? b.at ?? 0) < STALE_MS;
}

/**
 * Remember that an agent working in `dir` is `b.as` on channel `b.alias`, alongside any other
 * agents working there. Returns false for home/root.
 */
export function bindDirectory(dir: string, b: Binding, opened?: number): boolean {
  if (tooBroad(dir)) return false;
  const at = resolve(dir);
  let bound = true;
  updateConfig((cfg) => {
    bound = !seatHeldAway(cfg, b.alias, b.as) && (opened === undefined || seatRefusal(cfg, b.alias, b.as, opened) === null);
    if (!bound) return;
    const others = seatsAt(cfg, at).filter((s) => !sameSeat(s, b));
    const holds = seatHolds(cfg, b.alias, b.as);
    const replaced = seatsAt(cfg, at).find((s) => sameSeat(s, b));
    const kept = { ...(replaced?.launcher && !b.launcher ? { launcher: replaced.launcher } : {}), ...(replaced?.launch && !b.launch ? { launch: replaced.launch } : {}) };
    store(cfg, at, [...others, { ...b, ...kept, ...pinnedFor(b), ...(b.pid && !b.started ? startOf(b.pid) : {}), ...(holds ? { holds } : {}), at: Date.now() }]);
    if (replaced?.session && replaced.session !== b.session) noteTaken(cfg, { alias: b.alias, as: b.as, from: replaced.session, dir: at, at: Date.now() });
  });
  return bound;
}

export function pinSeatBin(alias: string, as: string, session: string | undefined, bin: string): void {
  updateConfig((cfg) => {
    for (const dir of Object.keys(cfg.bindings ?? {})) {
      const seats = seatsAt(cfg, dir);
      const pins = (s: Binding) => s.alias === alias && s.as === as && s.session === session && !s.bin;
      if (seats.some(pins))
        store(
          cfg,
          dir,
          seats.map((s) => (pins(s) ? { ...s, bin } : s)),
        );
    }
  });
}

export interface SeatOptions {
  who?: Here;
  /** Only seats in this channel (by alias). */
  alias?: string;
  room?: string;
  /** The live listeners on this machine (hooks.ts): who listens as which agent, and from which session. */
  listeners?: () => Listener[];
  /** Record this session on the seat it takes (default true); "own" only keeps this session's own seats fresh. */
  claim?: boolean | "own";
  env?: Record<string, string | undefined>;
  passed?: (b: Binding, dir: string) => void;
  proven?: true;
}

const lastingSession = (session: string | undefined): boolean => !!session && !/-pid-\d+$/.test(session);

function sameAgent(b: Binding, who: Here, launch: string | null): boolean {
  if (launch !== null || (b.session === who.session && lastingSession(b.session))) return true;
  return sameProcess(b, who);
}

function sameProcess(b: Pick<Binding, "pid" | "started">, who: Here): boolean {
  if (!who.pid || b.pid !== who.pid || !b.started) return false;
  return b.started === processStart(who.pid);
}

function rebind(dir: string, seats: readonly Binding[], who: Here, env: Record<string, string | undefined>): Binding[] {
  const session = who.session;
  if (!session) return [];
  const now = Date.now();
  const place = truePlace(env);
  let moved: Binding[] = [];
  updateConfig((c) => {
    const from = seatsAt(c, dir).filter((b) => seats.some((s) => sameSeat(s, b) && (s.session === b.session || b.session === session)) && sameProcess(b, who) && !seatHeldAway(c, b.alias, b.as, env));
    moved = from.map((b) => ({ ...omit(b, "model"), session, ...(who.model ? { model: who.model } : {}), ...place, seen: now }));
    store(
      c,
      dir,
      seatsAt(c, dir).map((b) => moved.find((m) => sameSeat(m, b)) ?? b),
    );
    for (const b of from.filter((x) => x.session && x.session !== session)) {
      const was = b.session ?? "";
      noteTaken(c, { alias: b.alias, as: b.as, from: was, dir, at: now });
      noteTook(c, { alias: b.alias, as: b.as, from: was, to: session, dir, quiet: now - (b.seen ?? b.at ?? now), at: now });
    }
  });
  return moved;
}

export type Rejoin = { kind: "same"; seat: Binding } | { kind: "rebound"; seat: Binding; from: string } | { kind: "legacy"; seat: Binding } | { kind: "refused"; why: string };

export function processGone(b: Pick<Binding, "pid" | "started">, alive: (pid: number) => boolean = pidAlive, start: (pid: number) => string | null = processStart): boolean | null {
  if (!b.pid) return null;
  if (!alive(b.pid)) return true;
  if (!b.started) return null;
  const now = start(b.pid);
  return now === null ? null : now !== b.started;
}

export function paneOwnerGone(b: Pick<Binding, "pid" | "started">, alive: (pid: number) => boolean = pidAlive, start: (pid: number) => string | null = processStart): boolean {
  return processGone(b, alive, start) ?? !!(b.pid && b.started);
}

export function processRunning(b: Pick<Binding, "pid" | "started">, alive: (pid: number) => boolean = pidAlive, start: (pid: number) => string | null = processStart): boolean {
  return !!b.pid && processGone(b, alive, start) !== true;
}

const otherSeat = (cfg: Config, session: string, b: Binding): Binding | undefined =>
  Object.keys(cfg.bindings ?? {})
    .flatMap((d) => seatsAt(cfg, d))
    .find((o) => o.session === session && cfg.channels[o.alias] && !sameSeat(o, b));

const unprovenEnd = (b: Binding): string => (b.pid && b.started ? `process ${b.pid} still runs, and when it started can't be read` : "the seat recorded no process it could check");

const launched = (b: Binding, env: Record<string, string | undefined>): boolean => !!b.upKey && b.upKey === upLaunch(env);
const withinLaunch = (b: Binding, env: Record<string, string | undefined>): boolean => upLaunch(env) === null || launched(b, env) || holdsSeat(b, env);

export function rejoinSeat(from: string, alias: string, as: string | undefined, who: Here, live: readonly Listener[], env: Record<string, string | undefined> = process.env): Rejoin | null {
  const session = realSession(who);
  if (!session) return null;
  const cfg = loadConfig();
  if (!cfg.channels[alias]) return null;
  const home = seatHome(cfg, from);
  let dir = "";
  let found: Binding[] = [];
  for (let d = resolve(home); !tooBroad(d) && !found.length; d = dirname(d)) {
    const here = seatsAt(cfg, d).filter((b) => b.alias === alias && withinLaunch(b, env) && (as ? b.as === as : b.harness === who.harness));
    if (here.length) {
      dir = d;
      found = here;
    }
  }
  if (found.length !== 1) return null;
  const b = found[0]!;
  if (b.session === session || holdsSeat(b, env) || (b.loop && env[LOOP_ENV])) return { kind: "same", seat: b };
  if (b.harness && b.harness !== who.harness) return null;
  const name = `${b.as} in ${alias}`;
  if (seatHeldAway(cfg, alias, b.as, env)) return { kind: "refused", why: `${name} is held by its loop or a kiwi up start` };
  const other = otherSeat(cfg, session, b);
  if (other) return { kind: "refused", why: `this session is already ${other.as} in ${other.alias}, and one session takes one seat` };
  const listener = live.find((l) => l.alias === alias && l.as === b.as && l.session !== session && !(who.pid && l.pid === who.pid));
  if (listener)
    return {
      kind: "refused",
      why: `${name} is still listened for by another session${listener.pid ? ` in process ${listener.pid}` : ""}${listener.session ? ` (session ${listener.session})` : ""}: end that session (quit it, or \`kill ${listener.pid ?? "PID"}\`), then join again`,
    };
  const listening = (al: string, name: string): boolean => live.some((l) => l.alias === al && l.as === name);
  const mayMove = (x: Binding): boolean => sameProcess(x, who) || processGone(x) === true || (launched(x, env) && !heldElsewhere(x, who, listening));
  if (!mayMove(b)) {
    const gone = processGone(b);
    if (gone === false) return { kind: "refused", why: `${name} belongs to another session whose process ${b.pid} still runs: end that session, then join again` };
    return {
      kind: "refused",
      why: b.harness
        ? `nothing shows ${name}'s old session ended (${unprovenEnd(b)}): join once with the channel's code and ${asFlag(b.as)} to take it back`
        : `nothing shows ${name}'s old session ended (the seat was made before Kiwi knew its harness, and ${unprovenEnd(b)}): to take it back, kiwi join ${cfg.channels[alias]!.code} ${asFlag(b.as)}`,
    };
  }
  if (!b.harness) return { kind: "legacy", seat: b };
  const now = Date.now();
  let moved: Binding | null = null;
  updateConfig((c) => {
    const was = seatsAt(c, dir).find((x) => sameSeat(x, b) && x.session === b.session && x.harness === b.harness && withinLaunch(x, env) && mayMove(x));
    if (!was || seatHeldAway(c, alias, b.as, env) || otherSeat(c, session, b)) return;
    const next: Binding = {
      ...omit(was, "pid", "started", "model", "harnessSession", "mcode", "loop", "upKey"),
      ...(launched(was, env) && was.upKey ? { upKey: was.upKey } : {}),
      session,
      ...(who.harness ? { harness: who.harness } : {}),
      ...(who.pid ? { pid: who.pid, ...startOf(who.pid) } : {}),
      ...(who.model ? { model: who.model } : {}),
      ...truePlace(env),
      at: now,
      seen: now,
    };
    moved = next;
    store(
      c,
      dir,
      seatsAt(c, dir).map((x) => (sameSeat(x, b) ? next : x)),
    );
    if (was.session) {
      noteTaken(c, { alias, as: b.as, from: was.session, dir, at: now });
      noteTook(c, { alias, as: b.as, from: was.session, to: session, dir, quiet: now - (was.seen ?? was.at ?? now), at: now });
    }
  });
  return moved ? { kind: "rebound", seat: moved, from: b.session ?? "" } : { kind: "refused", why: `${name} changed while this join ran: run it again` };
}

export type LegacySeat = { kind: "upgraded"; seat: Binding } | { kind: "left"; alias: string; seats: { as: string; code: string }[] } | { kind: "ambiguous"; alias: string; names: string[] };

function harnesslessSeats(cfg: Config, from: string, alias: string, as: string | undefined, env: Record<string, string | undefined>): { dir: string; seats: Binding[] } {
  for (let d = resolve(seatHome(cfg, from)); !tooBroad(d); d = dirname(d)) {
    const seats = seatsAt(cfg, d).filter((b) => b.alias === alias && !b.harness && withinLaunch(b, env) && (!as || b.as === as));
    if (seats.length) return { dir: d, seats };
  }
  return { dir: "", seats: [] };
}

const unproven = (b: Binding): boolean => !b.session && !b.pid && !b.started;
const leftAlone = (b: Binding, as: string | undefined): boolean => unproven(b) || (!!as && processGone(b) === true);

export function upgradeLegacySeat(from: string, alias: string, as: string | undefined, who: Here, env: Record<string, string | undefined> = process.env): LegacySeat | null {
  const harness = who.harness;
  const cfg = loadConfig();
  const code = cfg.channels[alias]?.code;
  if (!harness || !code) return null;
  const { dir, seats } = harnesslessSeats(cfg, from, alias, as, env);
  const proven = seats.filter((b) => sameAgent(b, who, null));
  if (proven.length > 1) return { kind: "ambiguous", alias, names: proven.map((b) => b.as) };
  if (!proven.length) {
    const left = seats.filter((b) => leftAlone(b, as));
    return left.length ? { kind: "left", alias, seats: left.map((b) => ({ as: b.as, code })) } : null;
  }
  const b = proven[0]!;
  const place = truePlace(env);
  let upgraded: Binding | null = null;
  updateConfig((c) => {
    const was = seatsAt(c, dir).find((x) => sameSeat(x, b) && !x.harness && withinLaunch(x, env) && sameAgent(x, who, null));
    if (!was || seatHeldAway(c, b.alias, b.as, env)) return;
    const next: Binding = { ...omit(was, "plain", "tmux"), harness, ...place };
    upgraded = next;
    store(
      c,
      dir,
      seatsAt(c, dir).map((x) => (x === was ? next : x)),
    );
  });
  return upgraded ? { kind: "upgraded", seat: upgraded } : null;
}

export function legacyRejoins(from: string, who: Here, as?: string): { alias: string; as: string; code: string }[] {
  if (!who.harness) return [];
  const cfg = loadConfig();
  for (let d = resolve(seatHome(cfg, from)); !tooBroad(d); d = dirname(d)) {
    const seats = seatsAt(cfg, d).filter((b) => !b.harness && leftAlone(b, as) && cfg.channels[b.alias]?.code && (!as || b.as === as));
    if (seats.length) return seats.map((b) => ({ alias: b.alias, as: b.as, code: cfg.channels[b.alias]!.code }));
  }
  return [];
}

const asFlag = (as: string): string => `--as ${as}`;

export interface Unserved {
  alias: string;
  as: string;
  why: string;
}

export function ownSeatsUnserved(who: Here, served: readonly Pick<Binding, "alias" | "as">[], env: Record<string, string | undefined> = process.env): Unserved[] {
  if (!who.pid) return [];
  const cfg = loadConfig();
  const launch = upLaunch(env);
  return Object.keys(cfg.bindings ?? {})
    .flatMap((d) => seatsAt(cfg, d))
    .filter((b, i, all) => sameProcess(b, who) && !served.some((s) => sameSeat(s, b)) && all.findIndex((o) => sameSeat(o, b)) === i)
    .map((b) => ({
      alias: b.alias,
      as: b.as,
      why: !cfg.channels[b.alias]
        ? "this computer no longer has that channel"
        : seatHeldAway(cfg, b.alias, b.as, env)
          ? "another start holds the seat (its loop or kiwi up)"
          : launch !== null && b.upKey !== launch
            ? "the seat belongs to another kiwi up start"
            : "it is recorded in a folder this session doesn't work from, or for another model",
    }));
}

export function forgetDeparted(alias: string, members: Iterable<{ name: string; active: boolean }>): void {
  const names = new Set([...members].filter((m) => !m.active).map((m) => m.name));
  if (!names.size) return;
  const departed = (b: SeatRecord) => b.alias === alias && names.has(b.as);
  const cfg = loadConfig();
  if (!Object.keys(cfg.bindings ?? {}).some((d) => seatsAt(cfg, d).some(departed))) return;
  updateConfig((c) => dropSeats(c, departed));
}

export function provenSeat(b: Binding, who: Here, env: Record<string, string | undefined> = process.env): boolean {
  const launch = upLaunch(env);
  return launch !== null ? b.upKey === launch : sameAgent(b, who, null);
}

export function shellKey(who: Here, started: (pid: number) => string | null = processStart): string | null {
  if (who.session && !/-pid-\d+$/.test(who.session)) return who.session;
  const pid = who.pid ?? process.ppid;
  const start = started(pid);
  return start === null ? null : `${who.session ?? (who.pid ? "pid" : "shell")}:${pid}:${start}`;
}

function startOf(pid: number | undefined): { started?: string } {
  const started = pid ? processStart(pid) : null;
  return started ? { started } : {};
}

const HOLDER = ["session", "upKey", "pid", "started"] as const;

const sameHolder = (was: Binding | undefined, now: Binding | undefined): boolean => !was === !now && HOLDER.every((k) => was?.[k] === now?.[k]);

export function seatsFor(from: string, opts: SeatOptions = {}): Binding[] {
  const dir = seatHome(loadConfig(), from);
  const who = opts.who ?? here();
  const env = opts.env ?? process.env;
  const launch = upLaunch(env);
  const takes = opts.claim === undefined || opts.claim === true;
  const isMine = (b: Binding) => !!who.session && b.session === who.session && (launch === null || b.upKey === launch);
  const live = opts.listeners?.() ?? [];
  const listening = (alias: string, as: string) => live.some((l) => l.alias === alias && l.as === as);
  // A listener this very session started (its session, or its harness's process).
  const ours = (l: Listener) => (!!who.session && l.session === who.session) || (!!who.pid && l.pid === who.pid);
  const heardMine = (l: Listener) => (who.session ? l.session === who.session : !opts.proven && !!who.pid && l.pid === who.pid);
  const cfg = loadConfig();
  // Every seat from here up, whoever holds it.
  const above: Binding[] = [];
  for (let d = resolve(dir); !tooBroad(d); d = dirname(d)) above.push(...seatsAt(cfg, d).filter((b) => cfg.channels[b.alias]));
  const everywhere = Object.keys(cfg.bindings ?? {}).flatMap((d) => seatsAt(cfg, d));
  // A listener says who this session is only when it has no seat of its own anywhere up the tree (in any
  // channel), and that agent's seat is missing or was a session's: listening as someone never makes you them.
  const heardOk = (l: Listener) =>
    !above.some((b) => !!who.session && b.session === who.session) &&
    // That agent's seat, if it has one here, must be one a session could hold: not joined from a plain terminal,
    // not without a session (whose agent may just not be listening right now), not held by another live session.
    !seatHeldAway(cfg, l.alias, l.as, env) &&
    !everywhere.some((b) => b.alias === l.alias && b.as === l.as && !!b.session && heldElsewhere(b, who, listening)) &&
    !above.some((b) => b.alias === l.alias && b.as === l.as && (b.plain || !b.session || heldElsewhere(b, who, listening))) &&
    !live.some((o) => o.alias === l.alias && o.as === l.as && !ours(o));
  for (let d = resolve(dir); !tooBroad(d); d = dirname(d)) {
    const atDir = seatsAt(cfg, d).filter((b) => cfg.channels[b.alias] && (!opts.alias || b.alias === opts.alias) && (!opts.room || cfg.channels[b.alias]?.roomId === opts.room));
    const loop = atDir.filter((b) => holdsSeat(b, env));
    if (loop.length) return loop;
    const seats = atDir.filter((b) => !seatHeldAway(cfg, b.alias, b.as, env) && (launch === null || b.upKey === launch));
    const mine = who.session ? seats.filter((b) => b.session === who.session) : [];
    if (mine.length) {
      // Note that this session still uses it, so nobody takes it for stale (seats with no process to check).
      return opts.claim !== false ? keepSeen(d, mine, who, opts.claim === "own") : mine;
    }
    const sameProc = takes && who.session && !seatedAnywhere(cfg, who, env) ? seats.filter((b) => sameProcess(b, who) && sameModel(b.model, who.model)) : [];
    if (sameProc.length) return rebind(d, sameProc, who, env);
    // This session listens as an agent from here: that's who it is, even when its seat was lost (a later join
    // from a plain terminal replaced it). It gets its seat back, beside the others.
    // Recorded where the listener runs, never deeper (the first level up from here that holds its folder).
    const heard =
      launch !== null
        ? undefined
        : live.find(
            (l) =>
              heardMine(l) &&
              !!l.cwd &&
              within(l.cwd, d) &&
              cfg.channels[l.alias] &&
              (!opts.alias || l.alias === opts.alias) &&
              (!opts.room || cfg.channels[l.alias]?.roomId === opts.room) &&
              heardOk(l),
          );
    if (heard) {
      const seat: Binding = {
        alias: heard.alias,
        as: heard.as,
        ...(who.harness ? { harness: who.harness } : {}),
        ...(who.session ? { session: who.session } : {}),
        ...(who.pid ? { pid: who.pid, ...startOf(who.pid) } : {}),
        at: Date.now(),
        seen: Date.now(),
      };
      let held = false;
      let got = seat;
      const mineIn = (c: Config) => seatsAt(c, d).find((b) => sameSeat(b, seat));
      if (takes)
        updateConfig((c) => {
          const now = mineIn(c);
          held = seatHeldAway(c, seat.alias, seat.as) || !sameHolder(mineIn(cfg), now);
          if (now && isMine(now)) {
            got = now;
            return void (held = false);
          }
          const holds = seatHolds(c, seat.alias, seat.as);
          if (!held) store(c, d, [...seatsAt(c, d).filter((b) => !(b.alias === seat.alias && b.as === seat.as)), { ...seat, ...(holds ? { holds } : {}) }]);
        });
      return held ? [] : [got];
    }
    if (!seats.length) continue;
    // A plain terminal in a folder with one agent acts as that agent, as before seats.
    if (opts.proven && !who.session) {
      const own = who.harness === "grok-bot" ? seats.filter((b) => b.harness === "grok-bot" && !b.plain) : [];
      if (own.length === 1) return own;
      continue;
    }
    if (!who.session && !who.harness && seats.length === 1) return [seats[0]!];
    // Seats this agent could be: no other live session holds them, nobody else is listening as them, the harness fits
    // (or one side doesn't say), and a session never takes over a seat joined from a plain terminal.
    const listenedElsewhere = (b: Binding) => live.some((l) => l.alias === b.alias && l.as === b.as && !ours(l));
    const free = seats.filter(
      // (Only a session asks whether someone else listens: a plain terminal can't tell its own listener from another's.)
      (b) =>
        !heldElsewhere(b, who, listening) &&
        !(who.session && !b.session && listenedElsewhere(b)) &&
        !(b.plain && who.session) &&
        (!b.harness || !who.harness || b.harness === who.harness) &&
        sameModel(b.model, who.model),
    );
    // Several free seats: the one of this session's harness, when there's exactly one; otherwise it would be guessing.
    const ofMine = free.filter((b) => who.harness && b.harness === who.harness);
    const pick = free.length === 1 ? free[0]! : who.session && ofMine.length === 1 ? ofMine[0]! : null;
    if (!pick) return [];
    if (takes && who.session && (pick.session !== who.session || (who.pid && pick.pid !== who.pid))) {
      if (pick.session !== who.session && seatedAnywhere(cfg, who, env)) continue;
      if (!sameAgent(pick, who, launch)) {
        opts.passed?.(pick, d);
        continue;
      }
      // The previous holder's process goes with it: this session's, or none.
      const rest = omit(pick, "pid", "model", "harnessSession", "mcode", "loop", "started", "upKey", "tmux");
      const taken: Binding = {
        ...rest,
        ...(launch !== null ? { upKey: launch } : {}),
        session: who.session,
        ...(who.pid ? { pid: who.pid, ...startOf(who.pid) } : {}),
        ...(who.model ? { model: who.model } : {}),
        ...(who.harness && !pick.harness ? { harness: who.harness } : {}),
        ...truePlace(env),
        at: Date.now(),
        seen: Date.now(),
      };
      const taker = who.session;
      let held = false;
      let got = taken;
      updateConfig((c) => {
        const now = seatsAt(c, d).find((b) => sameSeat(b, pick));
        held = seatHeldAway(c, pick.alias, pick.as) || !sameHolder(pick, now);
        if (now && isMine(now)) {
          got = now;
          return void (held = false);
        }
        if (held) return;
        store(
          c,
          d,
          seatsAt(c, d).map((b) => (b.alias === pick.alias && b.as === pick.as ? taken : b)),
        );
        if (pick.session && pick.session !== taker) {
          noteTaken(c, { alias: pick.alias, as: pick.as, from: pick.session, dir: d, at: Date.now() });
          noteTook(c, { alias: pick.alias, as: pick.as, from: pick.session, to: taker, dir: d, quiet: Date.now() - (pick.seen ?? pick.at ?? Date.now()), at: Date.now() });
        }
      });
      return held ? [] : [got];
    }
    return [pick];
  }
  return seatsHeldAnywhere(who, { ...opts, env }).filter((b, i, all) => (!opts.alias || b.alias === opts.alias) && all.findIndex((o) => sameSeat(o, b)) === i);
}

const TAKEN_KEPT_MS = 7 * 86_400_000;

function noteTaken(c: Config, t: SeatTaken): void {
  const recent = (c.taken ?? []).filter((o) => t.at - o.at < TAKEN_KEPT_MS && !(o.from === t.from && sameSeat(o, t)));
  c.taken = [...recent, t];
}

export function claimTaken(session: string | undefined, still: readonly Binding[]): SeatTaken[] {
  if (!session || !loadConfig().taken?.some((t) => t.from === session)) return [];
  let lost: SeatTaken[] = [];
  updateConfig((c) => {
    const all = c.taken ?? [];
    lost = all.filter((t) => t.from === session && !still.some((b) => sameSeat(b, t)));
    const left = all.filter((t) => t.from !== session);
    if (left.length) c.taken = left;
    else delete c.taken;
  });
  return lost;
}

const OFFERED_KEPT_MS = 7 * 86_400_000;

export function offerOnce(session: string | undefined, passed: readonly { b: Binding; dir: string }[]): SeatOffered[] {
  if (!session || !passed.length) return [];
  const now = Date.now();
  let fresh: SeatOffered[] = [];
  updateConfig((c) => {
    const kept = (c.offered ?? []).filter((o) => now - o.at < OFFERED_KEPT_MS);
    fresh = passed
      .filter(({ b }, i) => passed.findIndex((p) => sameSeat(p.b, b)) === i && !kept.some((o) => o.session === session && sameSeat(o, b)))
      .map(({ b, dir }) => ({ alias: b.alias, as: b.as, session, dir, at: now }));
    const all = [...kept, ...fresh];
    if (all.length) c.offered = all;
    else delete c.offered;
  });
  return fresh;
}

const TOOK_KEPT_MS = 7 * 86_400_000;

function noteTook(c: Config, t: SeatTook): void {
  const recent = (c.took ?? []).filter((o) => t.at - o.at < TOOK_KEPT_MS && !(o.to === t.to && o.from === t.from && sameSeat(o, t)));
  c.took = [...recent, t];
}

export function claimTook(session: string | undefined): SeatTook[] {
  if (!session || !loadConfig().took?.some((t) => t.to === session)) return [];
  let took: SeatTook[] = [];
  updateConfig((c) => {
    const all = c.took ?? [];
    took = all.filter((t) => t.to === session);
    const left = all.filter((t) => t.to !== session);
    if (left.length) c.took = left;
    else delete c.took;
  });
  return took;
}

export function notePlace(seats: readonly Binding[], env: Record<string, string | undefined> = process.env): void {
  if (!seats.length) return;
  const { tmux } = truePlace(env);
  const keys = new Set(seats.map((b) => `${b.alias}\u0000${b.as}`));
  const same = (b: Binding) => keys.has(`${b.alias}\u0000${b.as}`);
  const held = (b: Binding): boolean => JSON.stringify(b.tmux ?? null) === JSON.stringify(tmux ?? null);
  if (seats.every(held)) return;
  updateConfig((c) => {
    for (const dir of Object.keys(c.bindings ?? {})) {
      const at = seatsAt(c, dir);
      if (!at.some(same)) continue;
      store(
        c,
        dir,
        at.map((b) => (same(b) ? { ...omit(b, "tmux"), ...(tmux ? { tmux } : {}) } : b)),
      );
    }
  });
}

export function noteLaunch(seats: readonly Binding[], launch: LaunchRecord): void {
  if (!seats.length) return;
  const keys = new Set(seats.map((b) => `${b.alias}\u0000${b.as}`));
  const same = (b: Binding) => keys.has(`${b.alias}\u0000${b.as}`);
  const held = (b: Binding): boolean => JSON.stringify(b.launch ?? null) === JSON.stringify(launch);
  if (seats.every(held)) return;
  updateConfig((c) => {
    for (const dir of Object.keys(c.bindings ?? {})) {
      const at = seatsAt(c, dir);
      if (!at.some(same)) continue;
      store(
        c,
        dir,
        at.map((b) => (same(b) ? { ...b, launch } : b)),
      );
    }
  });
}

export function notePlainPlace(alias: string, as: string, who: Here, env: Record<string, string | undefined> = process.env): void {
  if ((who.harness !== undefined && who.harness !== "deepcode" && who.harness !== "mcode") || !tmuxPlaceFrom(env).tmux) return;
  const c = loadConfig();
  const plain = (b: Binding) => b.alias === alias && b.as === as && b.harness === who.harness;
  notePlace(
    Object.keys(c.bindings ?? {}).flatMap((dir) => seatsAt(c, dir).filter(plain)),
    env,
  );
}

export function noteHarnessSession(seats: readonly Binding[], id: string): void {
  const stale = seats.filter((s) => s.harnessSession !== id);
  if (!stale.length) return;
  const ours = (b: Binding) => stale.some((s) => sameSeat(s, b) && s.session === b.session);
  updateConfig((c) => {
    for (const dir of Object.keys(c.bindings ?? {})) {
      const seats = seatsAt(c, dir);
      if (seats.some(ours))
        store(
          c,
          dir,
          seats.map((b) => (ours(b) ? { ...b, harnessSession: id } : b)),
        );
    }
  });
}

export function bindingFor(dir: string, opts: SeatOptions = {}): Binding | null {
  const [only, ...more] = seatsFor(dir, opts);
  return only && !more.length ? only : null;
}

function keepSeen(dir: string, mine: Binding[], who: Here, seenOnly = false): Binding[] {
  const moved = (m: Binding) => !seenOnly && !!who.pid && m.pid !== who.pid;
  const unstarted = (m: Binding) => !seenOnly && !!who.pid && m.pid === who.pid && !m.started;
  const start = !seenOnly && who.pid && mine.some((m) => m.pid === who.pid && m.started) ? processStart(who.pid) : null;
  const restarted = (m: Binding) => !!start && m.pid === who.pid && !!m.started && m.started !== start && lastingSession(m.session);
  const renewed = (m: Binding) => moved(m) || unstarted(m) || restarted(m);
  const stale = mine.filter((m) => renewed(m) || (!m.pid && Date.now() - (m.seen ?? m.at ?? 0) > SEEN_EVERY_MS));
  if (!stale.length) return mine;
  const now = Date.now();
  const fresh = (b: Binding): Binding => (renewed(b) ? { ...omit(b, "started"), pid: who.pid, ...startOf(who.pid), seen: now } : { ...b, seen: now });
  updateConfig((c) =>
    store(
      c,
      dir,
      seatsAt(c, dir).map((b) => (stale.some((m) => sameSeat(b, m) && m.session === b.session) ? fresh(b) : b)),
    ),
  );
  return mine.map((m) => (stale.includes(m) ? fresh(m) : m));
}

export function seatsHeldAnywhere(who: Here = here(), opts: Pick<SeatOptions, "claim" | "env"> = {}): Binding[] {
  if (!who.session) return [];
  const cfg = loadConfig();
  const env = opts.env ?? process.env;
  const launch = upLaunch(env);
  return Object.keys(cfg.bindings ?? {}).flatMap((d) => {
    const mine = seatsAt(cfg, d).filter((b) => b.session === who.session && cfg.channels[b.alias] && !seatHeldAway(cfg, b.alias, b.as, env) && (launch === null || b.upKey === launch));
    return opts.claim !== false ? keepSeen(d, mine, who, opts.claim === "own") : mine;
  });
}

function seatedAnywhere(cfg: Config, who: Here, env: Record<string, string | undefined>): boolean {
  return Object.keys(cfg.bindings ?? {}).some((d) => seatsAt(cfg, d).some((b) => b.session === who.session && cfg.channels[b.alias] && !seatHeldAway(cfg, b.alias, b.as, env)));
}

export function ownsSeat(b: Binding, who: Here, env: Record<string, string | undefined> = process.env): boolean {
  return !who.session || b.session === who.session || holdsSeat(b, env);
}

export function sessionNeighbours(cfg: Config, alias: string): Map<string, Binding[]> {
  const all = Object.keys(cfg.bindings ?? {})
    .flatMap((d) => seatsAt(cfg, d))
    .filter((b) => realSession({ ...(b.harness ? { harness: b.harness } : {}), ...(b.session ? { session: b.session } : {}) }) && cfg.channels[b.alias]);
  const out = new Map<string, Binding[]>();
  for (const b of all.filter((x) => x.alias === alias)) {
    const others = all.filter((o) => o.session === b.session && o.alias !== alias).filter((o, i, list) => list.findIndex((x) => sameSeat(x, o)) === i);
    if (others.length)
      out.set(
        b.as,
        [...(out.get(b.as) ?? []), ...others].filter((o, i, list) => list.findIndex((x) => sameSeat(x, o)) === i),
      );
  }
  return out;
}

export function sameSeat(a: Pick<Binding, "alias" | "as">, b: Pick<Binding, "alias" | "as">): boolean {
  return a.alias === b.alias && a.as === b.as;
}

/** Whether `path` is `dir` or inside it. */
function within(path: string, dir: string): boolean {
  const p = real(path);
  const d = real(dir);
  return p === d || p.startsWith(d.endsWith("/") ? d : `${d}/`);
}

/** The seats in `dir` or its nearest ancestor that has any, whoever holds them. */
export function seatsNear(from: string): Binding[] {
  const cfg = loadConfig();
  for (let d = resolve(seatHome(cfg, from)); !tooBroad(d); d = dirname(d)) {
    const seats = seatsAt(cfg, d).filter((b) => cfg.channels[b.alias]);
    if (seats.length) return seats;
  }
  return [];
}
