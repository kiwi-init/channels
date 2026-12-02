import { loadConfig, type SeatRecord } from "../config.ts";
import { abandonReserved, bindReserved, newSeatToken, reserveSeat, SEAT_TOKEN, unbindReserved, UP_LAUNCH, type Liveness, type PlacedSeat } from "../hold.ts";
import { claudeArgv, type ClaudeAnswer, type ClaudeStatus } from "../loop/claude.ts";
import { launchShell, loginArgv } from "../loop/login-argv.ts";
import type { CommandKind } from "../login-shell.ts";
import { basename } from "node:path";
import { seatsFor } from "../seats.ts";
import { notAnsweringWhy } from "@kiwi/core/up-outcome.ts";
import { word } from "./launch.ts";
import { launchView, missingNames } from "./launch-record.ts";
import type { TypedLaunch } from "./pane.ts";
import { planUp, type SeatPlan } from "./plan.ts";

interface Child {
  pid: number;
  exited: Promise<number>;
}

export interface Started {
  place: string | null;
  claude: () => number | null;
  exited: Promise<number>;
  stop: () => Promise<void>;
}

export interface RestoreDeps {
  shell: string;
  bin: string;
  answerMs: number;
  baseline: (dir: string) => ReadonlySet<string> | null;
  envNames: (pid: number) => string[] | null;
  spawn: (argv: string[], cwd: string, env: Record<string, string>) => Child;
  claudeUnder: (root: number) => number | null;
  place: () => string | null;
  kind: (command: string) => Promise<CommandKind | null>;
  pane: ((launch: TypedLaunch, token: string) => Promise<Started | string>) | null;
  started: (pid: number) => string | null;
  transcript: (session: string) => boolean;
  transcriptSize: (session: string) => number;
  answer: (session: string, from: number, prompt: string) => ClaudeAnswer;
  status: (pid: number) => { status: ClaudeStatus; since: number | null } | null;
  waiting: () => void;
  stop: (pid: number) => Promise<void>;
  wake: (alias: string, as: string) => Promise<string | null>;
  seen: (token: string, alias: string, as: string) => string | null;
  forget: (token: string) => void;
  live: (b: SeatRecord) => Liveness;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  aborted: () => boolean;
}

export type Restored =
  | { kind: "restored"; session: string; resumed: boolean; dir: string; missing: string[]; place: string | null; exited: Promise<number> }
  | { kind: "running"; why: string }
  | { kind: "failed"; why: string; place?: string };

const POLL_MS = 100;
const LATE_POLL_MS = 1_000;
const READY_GRACE_MS = 15_000;

export const RESUMED_PROMPT = "kiwi up restarted this session after the computer restarted. Check `kiwi status` and the repository before you carry on: things may have moved since.";
export const FRESH_PROMPT = "kiwi up started this fresh session for your seat after the computer restarted. Carry on from the checkpoints above; check the repository before you act on them.";

function childEnv(env: Record<string, string | undefined>, token: string): Record<string, string> {
  const kept = Object.entries(env).flatMap(([k, v]): [string, string][] => (v === undefined || k === SEAT_TOKEN || k === "KIWI_CHANNEL" || k === UP_LAUNCH ? [] : [[k, v]]));
  return { ...Object.fromEntries(kept), [SEAT_TOKEN]: token, [UP_LAUNCH]: "1" };
}

function priorOf(prior: readonly PlacedSeat[]): PlacedSeat | null {
  return prior.reduce<PlacedSeat | null>((best, p) => (!best || (p.record.at ?? 0) > (best.record.at ?? 0) ? p : best), null);
}

type Launchable = Extract<SeatPlan, { kind: "restore" }>["launch"];

function refusal(alias: string, as: string, deps: RestoreDeps): Restored | { kind: "go"; launch: Launchable } {
  const plan = planUp(loadConfig(), deps.live, undefined, (b, dir) => launchView(b, deps.baseline(dir))).find((p) => p.alias === alias && p.as === as);
  if (!plan) return { kind: "failed", why: `${as} has no seat in ${alias} on this computer` };
  switch (plan.kind) {
    case "restore":
      return { kind: "go", launch: plan.launch };
    case "idle":
    case "stopped":
      return { kind: "go", launch: plan.start.kind === "restore" ? plan.start.launch : { kind: "unrecorded", launcher: null } };
    case "running":
      return { kind: "running", why: plan.why };
    case "loop":
      return { kind: "failed", why: `${as} in ${alias} runs under kiwi loop: run kiwi up without --seat, and it starts the loop again` };
    case "unsupported":
    case "tool":
    case "unknown":
    case "skipped":
    case "launch":
      return { kind: "failed", why: plan.why };
  }
}

export function launcherRefusal(command: string, kind: CommandKind | null, typed: boolean, shell: string): string | null {
  switch (kind) {
    case null:
    case "executable":
      return null;
    case "function":
      return typed || basename(launchShell(shell)) === "zsh"
        ? null
        : `its launcher ${command} is a ${basename(launchShell(shell))} function, which runs only when kiwi up types it into the agent's own pane, and that pane can't take it now: make it a script on your PATH`;
    case "alias":
      return typed ? null : `its launcher ${command} is an alias, which runs only when kiwi up types it into the agent's own pane, and that pane can't take it now: make it a script on your PATH`;
    case "builtin":
      return `its launcher ${command} is a shell builtin, not a command that starts Claude Code`;
    case "missing":
      return `its launcher ${command} isn't a command your login shell knows`;
  }
}

export async function restoreSeat(alias: string, as: string, bindMs: number, deps: RestoreDeps, env: Record<string, string | undefined> = process.env): Promise<Restored> {
  const refused = refusal(alias, as, deps);
  if (refused.kind !== "go") return refused;
  const launch = refused.launch;
  const first = launch.launcher?.[0];
  const unrunnable = first ? launcherRefusal(first, await deps.kind(first), deps.pane !== null, deps.shell) : null;
  if (unrunnable) return { kind: "failed", why: unrunnable };
  const token = newSeatToken();
  const reserved = reserveSeat(alias, as, token, deps.live);
  switch (reserved.kind) {
    case "no-seat":
      return { kind: "failed", why: `${as} has no seat in ${alias} on this computer` };
    case "running":
      return { kind: "running", why: "its session is still running" };
    case "starting":
      return { kind: "running", why: reserved.up ? "another kiwi up is starting it" : "its kiwi loop holds it" };
    case "unknown":
      return { kind: "failed", why: reserved.why };
    case "held":
      break;
  }
  const { prior } = reserved;
  const last = priorOf(prior);
  if (!last) {
    abandonReserved(alias, as, token);
    return { kind: "failed", why: `${as} has no seat in ${alias} on this computer` };
  }
  const resume = last.record.session && deps.transcript(last.record.session) ? last.record.session : undefined;
  const prompt = resume ? RESUMED_PROMPT : FRESH_PROMPT;
  const from = resume ? deps.transcriptSize(resume) : 0;
  const words = launch.launcher ?? [deps.bin];
  const replay = launch.kind === "ready" ? launch.args : [];
  const model = last.record.model && !replay.includes("--model") ? { model: last.record.model } : {};
  const tail = claudeArgv({ bin: "", ...(resume ? { resume } : {}), ...model, prompt }).slice(1);
  const argv = [...words, ...replay, ...tail];
  const vars = { KIWI_CHANNEL: alias, KIWI_AS: as };
  const childEnvOf = childEnv(env, token);
  const dir = last.dir;
  const run = await begin();
  if (typeof run === "string") {
    abandonReserved(alias, as, token);
    return { kind: "failed", why: run };
  }
  const place = run.place ? { place: run.place } : {};
  try {
    return await settle(run);
  } finally {
    deps.forget(token);
  }

  async function begin(): Promise<Started | string> {
    if (deps.pane) return deps.pane({ argv, vars, dir }, token);
    const child = deps.spawn(loginArgv(deps.shell, argv, vars), dir, childEnvOf);
    return { place: deps.place(), claude: () => deps.claudeUnder(child.pid), exited: child.exited, stop: () => deps.stop(child.pid) };
  }

  async function settle(run: Started): Promise<Restored> {
    let exited = false;
    void run.exited.then(() => void (exited = true));
    const deadline = deps.now() + bindMs;
    let found: { pid: number; session: string } | null = null;
    while (!found && !exited && !deps.aborted() && deps.now() < deadline) {
      const pid = run.claude();
      const session = pid === null ? null : deps.started(pid);
      if (pid !== null && session) found = { pid, session };
      else await deps.sleep(POLL_MS);
    }
    const giveUp = async (why: string): Promise<Restored> => {
      await run.stop();
      abandonReserved(alias, as, token);
      return { kind: "failed", why, ...place };
    };
    if (!found)
      return giveUp(
        exited
          ? "Claude Code exited before it started a session"
          : deps.aborted()
            ? "stopped before the session took the seat"
            : `Claude Code didn't start a session within ${Math.round(bindMs / 1000)}s`,
      );
    const { pid, session } = found;
    const bound = bindReserved(alias, as, token, { harness: "claude", session, pid });
    if (bound.kind !== "changed") return giveUp("its reservation was gone before the session could take the seat");
    const undo = async (why: string): Promise<Restored> => {
      await run.stop();
      unbindReserved(alias, as, token, prior);
      return { kind: "failed", why, ...place };
    };
    const who = { harness: "claude" as const, session, pid };
    if (!seatsFor(dir, { who, env: childEnvOf, claim: false }).some((b) => b.alias === alias && b.as === as)) return undo("the new session doesn't find its seat from its folder");
    const readyBy = Math.max(deadline, deps.now() + READY_GRACE_MS);
    let seen = deps.seen(token, alias, as);
    while (seen !== session && !exited && !deps.aborted() && deps.now() < readyBy) {
      await deps.sleep(POLL_MS);
      seen = deps.seen(token, alias, as);
    }
    if (seen !== session) return undo(exited ? "Claude Code exited before its hooks took the seat" : "the new session's hooks never reported taking the seat (kiwi hooks status)");
    const noWake = await deps.wake(alias, as);
    if (noWake) return undo(`the new session can't be woken: ${noWake}`);
    const silent = await answered(session, pid, () => exited);
    const unchecked =
      launch.kind === "ready" && !launch.checked
        ? "; its launcher wasn't checked (the login shell's variables couldn't be read): if it was started through one, set it with kiwi up --set-launcher"
        : "";
    if (silent) return undo(notAnsweringWhy(`${silent}${unchecked}`, byHand(session)));
    const names = deps.envNames(pid);
    const missing = launch.kind === "ready" && names ? missingNames(launch.vars, names) : [];
    return { kind: "restored", session, resumed: !!resume, dir, missing, place: run.place, exited: run.exited };
  }

  function byHand(session: string): string {
    return `cd ${word(dir)} && ${[...words, ...replay, ...(resume ? ["--resume", session] : [])].map(word).join(" ")}`;
  }

  async function answered(session: string, pid: number, gone: () => boolean): Promise<string | null> {
    const since = session === resume ? from : 0;
    const waitBy = deps.now() + deps.answerMs;
    let begunAt: number | null = null;
    let sawBusy = false;
    let told = false;
    for (;;) {
      const seen = deps.answer(session, since, prompt);
      if (seen.kind === "answered" || seen.kind === "interrupted") return null;
      if (seen.kind === "error") return seen.line;
      if (seen.kind === "begun") begunAt ??= deps.now();
      const st = deps.status(pid);
      if (st?.status === "busy" || st?.status === "waiting") {
        sawBusy = true;
        begunAt ??= deps.now();
      }
      const idle = st?.status === "idle" || st?.status === "shell";
      if (begunAt !== null && idle && (sawBusy || (st !== null && st.since !== null && st.since > begunAt))) {
        const again = deps.answer(session, since, prompt);
        if (again.kind === "answered" || again.kind === "interrupted") return null;
        return again.kind === "error" ? again.line : "its first turn ended without an answer";
      }
      if (gone()) return "Claude Code exited before it answered";
      if (!told && deps.now() >= waitBy) {
        told = true;
        deps.waiting();
      }
      await deps.sleep(told ? LATE_POLL_MS : POLL_MS);
    }
  }
}
