import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { home, writePrivate, type Config } from "../config.ts";
import { SEAT_TOKEN, UP_LAUNCH } from "../hold.ts";
import { SESSION_MARKERS } from "../loop/login-argv.ts";
import { procArgs, procEnvNames, procEnvValue } from "../ancestry.ts";
import { claudeSession } from "../loop/claude.ts";
import { descendantsOf, processes, type Proc } from "../loop/kimi.ts";
import { runNow } from "../loop/tmux.ts";
import { pidAlive } from "../pid.ts";
import type { TmuxPlace } from "../tmux-pane.ts";
import { word } from "./launch.ts";

export const UP_TICKET = "KIWI_UP_TICKET";

const POSIX_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "ksh", "mksh", "dash", "yash"]);

const MARKED: ReadonlySet<string> = new Set([...SESSION_MARKERS, "KIWI_CHANNEL", SEAT_TOKEN, UP_LAUNCH, UP_TICKET]);

export interface PaneFacts {
  id: string;
  pid: number;
  dead: boolean;
  inMode: boolean;
  command: string;
  path: string;
  place: string;
  server: string;
}

const PANE_FACTS = ["#{pane_id}", "#{pane_pid}", "#{pane_dead}", "#{pane_in_mode}", "#{pane_current_command}", "#{pane_current_path}", "#{session_name}:#{window_index}", "#{start_time}"].join("\t");

export function paneFactsFrom(out: string): PaneFacts | null {
  const [id, pid, dead, inMode, command, path, place, server] = out.replace(/\r?\n$/, "").split("\t");
  const n = Number(pid);
  if (!id || !/^%\d+$/.test(id) || !Number.isInteger(n) || n <= 1 || !command || !path || !place || !server) return null;
  return { id, pid: n, dead: dead === "1", inMode: inMode === "1", command, path, place, server };
}

export interface PaneProbe {
  platform: NodeJS.Platform;
  facts: (socket: string, target: string) => PaneFacts | null;
  program: (pid: number) => string | null;
  children: (pid: number) => number;
  envNames: (pid: number) => string[] | null;
}

export const hostPaneProbe = (tmux: string): PaneProbe => ({
  platform: process.platform,
  facts: (socket, target) => {
    const r = runNow([tmux, "-u", "-S", socket, "display-message", "-p", "-t", target, PANE_FACTS]);
    return r.status === 0 ? paneFactsFrom(r.stdout) : null;
  },
  program: (pid) => procArgs(pid)?.[0] ?? null,
  children: (pid) => descendantsOf(pid, processes()).length,
  envNames: procEnvNames,
});

export interface PaneSpot {
  socket: string;
  pane: string;
  shell: number;
  cwd: string;
  place: string;
}

export type PaneCheck = { kind: "pane"; spot: PaneSpot } | { kind: "elsewhere"; why: string };

const elsewhere = (why: string): PaneCheck => ({ kind: "elsewhere", why });

const shellOf = (command: string): string => basename(command.replace(/^-/, ""));

function located(rec: TmuxPlace, dir: string, probe: PaneProbe): PaneFacts | string {
  if (!rec.where) return "its pane was recorded by an older Kiwi, which can't tell it from a later pane with the same number";
  const byId = probe.facts(rec.socket, rec.pane);
  if (byId && byId.server === rec.where.server) return byId;
  const byAddress = probe.facts(rec.socket, `=${rec.where.address}`);
  if (!byAddress || byAddress.server === rec.where.server) return "its pane is gone";
  if (byAddress.path !== dir) return `tmux restarted, and the pane at ${rec.where.address} is in another folder`;
  return byAddress;
}

export function seatPane(cfg: Config, alias: string, as: string): { tmux: TmuxPlace; dir: string } | null {
  const seen = Object.entries(cfg.bindings ?? {}).flatMap(([dir, v]) => (Array.isArray(v) ? v : [v]).flatMap((b) => (b.alias === alias && b.as === as ? [{ dir, tmux: b.tmux, at: b.at ?? 0 }] : [])));
  const last = seen.reduce<(typeof seen)[number] | null>((best, p) => (!best || p.at > best.at ? p : best), null);
  return last?.tmux ? { tmux: last.tmux, dir: last.dir } : null;
}

export function paneFor(rec: TmuxPlace | undefined, dir: string, probe: PaneProbe): PaneCheck {
  if (!rec) return elsewhere("no tmux pane is recorded for it");
  if (probe.platform !== "linux") return elsewhere("kiwi up types into an agent's pane only on Linux, where it can find the session it typed");
  const at = located(rec, dir, probe);
  if (typeof at === "string") return elsewhere(at);
  if (at.dead) return elsewhere(`its pane ${at.place} is dead`);
  if (at.inMode) return elsewhere(`its pane ${at.place} is in copy or view mode`);
  const shell = shellOf(at.command);
  const own = probe.program(at.pid);
  if (!own || shellOf(own) !== shell) return elsewhere(`its pane ${at.place} is running ${at.command}`);
  if (!POSIX_SHELLS.has(shell)) return elsewhere(`its pane ${at.place} runs ${shell}, which kiwi up doesn't type into`);
  if (probe.children(at.pid) > 0) return elsewhere(`the shell in its pane ${at.place} is running something`);
  const names = probe.envNames(at.pid);
  if (!names) return elsewhere(`the environment of the shell in its pane ${at.place} can't be read`);
  if (names.some((n) => MARKED.has(n))) return elsewhere(`the shell in its pane ${at.place} runs inside an agent's session`);
  return { kind: "pane", spot: { socket: rec.socket, pane: at.id, shell: at.pid, cwd: at.path, place: at.place } };
}

export interface TypedLaunch {
  argv: readonly string[];
  vars: Readonly<Record<string, string>>;
  dir: string;
}

export function typedLine(t: TypedLaunch, cwd: string, ticket: string, redeem: readonly string[]): string {
  const go = cwd === t.dir ? [] : ["builtin", "cd", "--", word(t.dir), "&&"];
  const marks = Object.entries({ ...t.vars, [UP_TICKET]: ticket, [UP_LAUNCH]: "1" }).map(([k, v]) => `${k}=${word(v)}`);
  const token = `${SEAT_TOKEN}="$(${[...redeem, "up", "--redeem", ticket].map(word).join(" ")})"`;
  return [...go, ...marks, token, ...t.argv.map(word)].join(" ");
}

const TICKET = /^[a-f0-9]{32}$/;

const TICKET_MS = 120_000;

const ticketFile = (ticket: string): string => join(home(), "up", `ticket-${createHash("sha256").update(ticket).digest("hex")}`);

export function newTicket(token: string): string {
  const ticket = randomBytes(16).toString("hex");
  writePrivate(ticketFile(ticket), token);
  return ticket;
}

export function redeemTicket(ticket: string, now = Date.now()): string | null {
  if (!TICKET.test(ticket)) return null;
  const file = ticketFile(ticket);
  const taken = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.taken`;
  try {
    renameSync(file, taken);
  } catch {
    // Redeemed already, dropped by its launch, or never written: a ticket works once.
    return null;
  }
  try {
    const token = readFileSync(taken, "utf8").trim();
    return token && now - statSync(taken).mtimeMs <= TICKET_MS ? token : null;
  } catch {
    // A stale taken file can be pruned while it is read: a stale ticket gives nothing.
    return null;
  } finally {
    rmSync(taken, { force: true });
  }
}

export function dropTicket(ticket: string): void {
  rmSync(ticketFile(ticket), { force: true });
}

const TICKET_FILE = /^ticket-[a-f0-9]{64}(\.\d+\.[a-f0-9]{12}\.taken)?$/;

export function pruneTickets(now = Date.now()): void {
  const dir = join(home(), "up");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    // No kiwi up has run here yet: no tickets to prune.
    return;
  }
  for (const name of names.filter((n) => TICKET_FILE.test(n))) {
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > TICKET_MS) rmSync(file, { force: true });
    } catch {
      // Redeemed or dropped meanwhile.
    }
  }
}

export interface PaneRun {
  tmux: (args: readonly string[]) => boolean;
  procs: () => Proc[];
  envValue: (pid: number, name: string) => string | null;
  isClaude: (pid: number) => boolean;
  alive: (pid: number) => boolean;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
}

export const hostPaneRun = (tmux: string, socket: string): PaneRun => ({
  tmux: (args) => runNow([tmux, "-u", "-S", socket, ...args]).status === 0,
  procs: processes,
  envValue: procEnvValue,
  isClaude: (pid) => claudeSession(pid) !== null,
  alive: pidAlive,
  kill: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone already (ESRCH), or not ours to signal: nothing left to stop there.
    }
  },
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});

const SETTLE_MS = 300;
const STOP_GRACE_MS = 5_000;
const EXIT_POLL_MS = 500;
const SCAN_MS = 500;

export async function typeInPane(spot: PaneSpot, line: string, run: PaneRun): Promise<string | null> {
  if (!run.tmux(["send-keys", "-t", spot.pane, "C-c"])) return `tmux couldn't reach its pane ${spot.place}`;
  await run.sleep(SETTLE_MS);
  if (!run.tmux(["send-keys", "-t", spot.pane, "C-e", "C-u"])) return `tmux couldn't clear the line in its pane ${spot.place}`;
  const buffer = `kiwi-up-${process.pid}`;
  const pasted = run.tmux(["set-buffer", "-b", buffer, "--", line]) && run.tmux(["paste-buffer", "-p", "-d", "-b", buffer, "-t", spot.pane]);
  if (!pasted) {
    run.tmux(["delete-buffer", "-b", buffer]);
    return `tmux couldn't type into its pane ${spot.place}`;
  }
  return run.tmux(["send-keys", "-t", spot.pane, "Enter"]) ? null : `tmux couldn't press Enter in its pane ${spot.place}`;
}

export interface PaneSession {
  claude: () => number | null;
  exited: Promise<number>;
  stop: () => Promise<void>;
}

export function paneSession(spot: PaneSpot, ticket: string, run: PaneRun): PaneSession {
  const marked = (): number[] => descendantsOf(spot.shell, run.procs()).flatMap((p) => (run.envValue(p.pid, UP_TICKET) === ticket ? [p.pid] : []));
  let found: number | null = null;
  let seen = false;
  let scanned = 0;
  const claude = (): number | null => {
    if (found !== null || Date.now() - scanned < SCAN_MS) return found;
    scanned = Date.now();
    const pids = marked();
    seen ||= pids.length > 0;
    found = pids.find(run.isClaude) ?? null;
    return found;
  };
  const exited = new Promise<number>((resolve) => {
    const timer = setInterval(() => {
      const gone = found !== null ? !run.alive(found) : seen && !marked().length;
      if (!gone) return;
      clearInterval(timer);
      resolve(0);
    }, EXIT_POLL_MS);
    timer.unref();
  });
  const stop = async (): Promise<void> => {
    const pids = [...new Set([...marked(), ...(found !== null ? [found] : [])])];
    const signal = (sig: NodeJS.Signals): void => {
      for (const pid of pids) run.kill(pid, sig);
    };
    signal("SIGTERM");
    for (let waited = 0; pids.some(run.alive) && waited < STOP_GRACE_MS; waited += 100) await run.sleep(100);
    signal("SIGKILL");
  };
  return { claude, exited, stop };
}
