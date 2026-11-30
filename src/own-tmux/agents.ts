import type { Config, SeatRecord } from "../config.ts";
import { loginPath, loginShell } from "../login-shell.ts";
import { loginArgv } from "../loop/login-argv.ts";
import { isLoopHarness, recipeFor, type LoopHarness } from "../loop/recipes.ts";
import { screenActivity } from "../daemon/wake-pane.ts";
import type { Vt } from "../vt/vt.ts";
import { stopTree } from "../stop-tree.ts";
import { seatArgv } from "../up/launch.ts";
import { OWN_SESSION } from "./server.ts";

type Ran = { status: number | null; stdout: string; stderr: string };

export interface OwnServer {
  readonly socket: string;
  tmux(args: readonly string[]): Promise<Ran>;
  vt?(pane: string): Vt | null;
}

export interface Placed {
  pane: string;
  window: string;
}

type PaneActivity = "working" | "waiting" | "idle";

export interface OwnAgent extends Placed {
  name: string;
  dir: string;
  dead: boolean;
  activity: PaneActivity | null;
  seat: { alias: string; code: string | null; as: string; harness: string | null } | null;
}

const PANE = /^%\d+$/;
const NAME_MAX = 64;
const LINE_MAX = 4096;
const FIELD = "\t";

export const isPane = (v: unknown): v is string => typeof v === "string" && PANE.test(v);

const failed = (what: string, r: Ran): Error => new Error(`${what}: ${r.stderr.trim() || `tmux exited with ${r.status ?? "a signal"}`}`);

export function startable(harness: string): LoopHarness {
  if (!isLoopHarness(harness)) throw new Error(`Kiwi doesn't start ${harness} yet`);
  const recipe = recipeFor(harness);
  if (recipe.screen) throw new Error(`${recipe.label} takes its first prompt typed into its window, which a new agent can't do yet`);
  return harness;
}

export async function harnessBin(harness: LoopHarness, env: Record<string, string | undefined> = process.env, login: () => Promise<string> = loginPath): Promise<string> {
  const program = recipeFor(harness).program;
  const bin = Bun.which(program, { PATH: env["PATH"] ?? "" }) ?? Bun.which(program, { PATH: await login() });
  if (!bin) throw new Error(`${program} isn't on your login shell's PATH`);
  return bin;
}

export function agentArgv(harness: string, line: string, bin: string, shell: string = loginShell()): string[] {
  const recipe = recipeFor(startable(harness));
  const said = line.trim();
  if (!said || said.length > LINE_MAX) throw new Error(`the first prompt must be 1 to ${LINE_MAX} characters`);
  const prompt = [said, ...(recipe.firstLine ? [recipe.firstLine] : [])].join("\n\n");
  return loginArgv(shell, recipe.argv({ bin, prompt }));
}

export function windowName(name: string | undefined, harness: string): string {
  const n = (name ?? "").replace(/[^\w.@+-]/g, "").slice(0, NAME_MAX);
  return n || harness;
}

export async function openWindow(t: OwnServer, at: { dir: string; name: string }, argv: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<Placed> {
  const r = await t.tmux([
    "new-window",
    "-d",
    "-t",
    `=${OWN_SESSION}:`,
    "-P",
    "-F",
    `#{pane_id}${FIELD}#{window_id}`,
    "-c",
    at.dir,
    "-n",
    at.name,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    ...argv,
  ]);
  const [pane, window] = r.stdout.trim().split(FIELD);
  if (r.status !== 0 || !isPane(pane) || !window) throw failed(`tmux on ${t.socket} didn't open a window`, r);
  return { pane, window };
}

async function paneState(t: OwnServer, pane: string): Promise<{ pid: number | null; dead: boolean }> {
  const r = await t.tmux(["display-message", "-p", "-t", pane, `#{pane_id}${FIELD}#{pane_pid}${FIELD}#{pane_dead}`]);
  const [id, pid, dead] = r.stdout.trim().split(FIELD);
  if (r.status !== 0 || id !== pane) throw failed(`no pane ${pane} in Kiwi's tmux`, r);
  if (dead === "1") return { pid: null, dead: true };
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 1) throw new Error(`pane ${pane} in Kiwi's tmux names no process to stop (pane_pid ${pid ?? "missing"})`);
  return { pid: n, dead: false };
}

async function keepWhenDone(t: OwnServer, pane: string): Promise<void> {
  const r = await t.tmux(["set-option", "-p", "-t", pane, "remain-on-exit", "on"]);
  if (r.status !== 0) throw failed(`couldn't keep pane ${pane} open after its agent stops`, r);
}

export async function stopAgent(t: OwnServer, pane: string, stop: (pid: number) => Promise<void> = stopTree): Promise<void> {
  const state = await paneState(t, pane);
  if (state.pid === null) return;
  await keepWhenDone(t, pane);
  await stop(state.pid);
}

export async function restartAgent(
  t: OwnServer,
  pane: string,
  dir: string,
  argv: readonly string[] | null,
  stop: (pid: number) => Promise<void> = stopTree,
  env: Readonly<Record<string, string>> = {},
): Promise<void> {
  await stopAgent(t, pane, stop);
  const r = await t.tmux(["respawn-pane", "-k", "-t", pane, "-c", dir, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), ...(argv ?? [])]);
  if (r.status !== 0) throw failed(`couldn't start pane ${pane} again`, r);
  await t.tmux(["set-option", "-p", "-u", "-t", pane, "remain-on-exit"]);
}

export async function closeAgent(t: OwnServer, pane: string, stop: (pid: number) => Promise<void> = stopTree): Promise<void> {
  await stopAgent(t, pane, stop);
  const r = await t.tmux(["kill-window", "-t", pane]);
  if (r.status !== 0) throw failed(`couldn't close pane ${pane}`, r);
}

function records(cfg: Config): { dir: string; record: SeatRecord }[] {
  return Object.entries(cfg.bindings ?? {}).flatMap(([dir, v]) => (Array.isArray(v) ? v : [v]).map((record) => ({ dir, record })));
}

export function seatIn(cfg: Config, socket: string, pane: string): { dir: string; record: SeatRecord } | null {
  return records(cfg).find((s) => s.record.tmux?.socket === socket && s.record.tmux.pane === pane) ?? null;
}

export function restartArgv(kiwi: readonly string[], seat: { dir: string; record: SeatRecord } | null): string[] | null {
  if (!seat) return null;
  const { alias, as, harness } = seat.record;
  if (harness === "claude" && !seat.record.loop) return seatArgv(kiwi, { kind: "restore", harness, alias, as, dir: seat.dir });
  if (harness && isLoopHarness(harness)) return seatArgv(kiwi, { kind: "loop", harness, alias, as, dir: seat.dir, staleHold: false });
  return null;
}

export async function listAgents(t: OwnServer, cfg: Config): Promise<OwnAgent[]> {
  const r = await t.tmux(["list-panes", "-s", "-t", `=${OWN_SESSION}`, "-F", ["#{pane_id}", "#{window_id}", "#{window_name}", "#{pane_current_path}", "#{pane_dead}", "#{@kiwi-hold}"].join(FIELD)]);
  if (r.status !== 0) return [];
  return r.stdout
    .split("\n")
    .map((line) => line.split(FIELD))
    .filter(([pane, , , , , hold]) => isPane(pane) && hold !== "1")
    .map(([pane = "", window = "", name = "", dir = "", dead = ""]) => {
      const seat = seatIn(cfg, t.socket, pane);
      const vt = dead === "1" ? null : (t.vt?.(pane) ?? null);
      return {
        pane,
        window,
        name,
        dir: seat?.dir ?? dir,
        dead: dead === "1",
        activity: vt ? screenActivity(vt.screen(), seat?.record.harness, vt.look()) : null,
        seat: seat ? { alias: seat.record.alias, code: cfg.channels[seat.record.alias]?.code ?? null, as: seat.record.as, harness: seat.record.harness ?? null } : null,
      };
    });
}
