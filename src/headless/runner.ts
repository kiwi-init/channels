import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { chmodSync, mkdirSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { binDir } from "@kiwi/core/node/shell-path.ts";
import { reason } from "@kiwi/core/client.ts";
import type { Activity } from "@kiwi/core/protocol.ts";
import { detectCard } from "../card.ts";
import { canonicalHarness } from "../seats.ts";
import { holdListener, type HeldListener } from "../daemon/rpc.ts";
import { openSession, type Agent, type AgentSession as ChannelSession } from "../agent.ts";
import { isAnswer } from "../agent/shared.ts";
import type { ChannelConfig } from "../config.ts";
import { home } from "../config.ts";
import { pendingDocWakes } from "../config/doc-wakes.ts";
import { HEADLESS, holdSeat, releaseSeat, SEAT_TOKEN, type HoldChange } from "../hold.ts";
import { selfArgv } from "../hooks/self.ts";
import { SESSION_MARKERS } from "../loop/login-argv.ts";
import { word } from "../up/launch.ts";
import { BUSY_TOO_LONG } from "./acp.ts";
import { briefText, nudge, RESTARTED, scheduledRun, type Seen } from "./brief.ts";
import { endedKey } from "@kiwi/core/finished.ts";
import { RAN_FACT } from "@kiwi/core/schedules.ts";
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
import type { AgentEvent, TurnUsage } from "./session.ts";
import { clearClaim, forgetSession, noteSession, sessionOf } from "./registry.ts";
import { startAgent, type StartedAgent } from "./start.ts";
import { knob } from "../knob.ts";

const POLL_MS = 2_000;
const FLUSH_MS = 5_000;
const SLEEP_STEP_MS = 250;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const QUICK_END_MS = 30_000;
const BACKOFF_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const FRESH_AFTER = 3;
const STALL_MS = 20 * 60_000;
const ROSTER_MS = 30_000;
const RENUDGE_MS = 30_000;
const RENUDGE_MAX_MS = 10 * 60_000;
const RENUDGE_LIMIT = 5;
const STALL_LIMIT = 3;

export function renudgeDelay(tries: number, first = RENUDGE_MS): number {
  return Math.min(RENUDGE_MAX_MS, first * 2 ** Math.max(0, tries));
}

class SeatHoldError extends Error {}

export interface HeadlessSeat {
  alias: string;
  cfg: ChannelConfig;
  me: string;
  token: string;
  provider: SpawnHarness;
  bin: string;
  path: string;
  model?: string;
  effort?: string;
}

const say = (line: string) =>
  Effect.sync(() => {
    // Written at once, not queued: a runner whose loop then blocks has still said where it was.
    try {
      writeSync(2, `${new Date().toISOString()} kiwi run: ${line}\n`);
    } catch {
      // No stderr to write to: the line goes unsaid.
    }
  });

function heldOrDie(change: HoldChange, seat: HeadlessSeat): Effect.Effect<void, SeatHoldError> {
  switch (change.kind) {
    case "changed":
      return Effect.void;
    case "no-seat":
      return Effect.fail(new SeatHoldError(`${seat.me} has no seat in ${seat.alias} on this computer: kiwi join from this folder first`));
    case "not-held":
      return Effect.fail(new SeatHoldError(`${seat.me} in ${seat.alias} lost its hold`));
    case "other-holder":
      return Effect.fail(new SeatHoldError(`${seat.me} in ${seat.alias} is held by another loop or runner`));
  }
}

const isFatal = (err: unknown): boolean => err instanceof SeatHoldError || isAnswer(err);

function retryDelay(fails: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.max(0, fails - 1));
}

const sleepWhile = (ms: number, keep: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    const until = Date.now() + ms;
    while (keep() && Date.now() < until) yield* Effect.sleep(Math.min(SLEEP_STEP_MS, Math.max(1, until - Date.now())));
  });

const hold = (seat: HeadlessSeat) => Effect.suspend(() => heldOrDie(holdSeat(seat.alias, seat.me, seat.token, Date.now(), process.pid, true), seat));

const look = (s: ChannelSession) =>
  Effect.gen(function* () {
    const { messages, state } = yield* s.state();
    const lead = state.lead === s.me;
    const at = yield* s.unreadAt(state, messages, lead ? {} : { forMe: true });
    const latest = at.seqs.at(-1);
    return { state, forMe: at.unread + pendingDocWakes(s.alias, s.me).length, ...(latest !== undefined ? { latest } : {}) } satisfies Seen;
  });

/**
 * Puts this kiwi on the agent's PATH as `kiwi`. It lives in a folder of its own, never the installed
 * CLI's (~/.kiwi/bin): written there it took the place of the app's launcher, and an update that removed
 * the versioned binary it named left every `kiwi` on the computer broken. When this kiwi's binary is gone
 * (an update replaced it under a running agent), the shim runs the installed kiwi instead.
 */
export function kiwiShim(
  dir: string,
  self: readonly string[],
  installed: string = join(binDir(), process.platform === "win32" ? "kiwi.exe" : "kiwi"),
  platform: NodeJS.Platform = process.platform,
): string {
  if (resolve(dir) === resolve(dirname(installed))) throw new Error(`the agent's kiwi shim can't go in ${dir}: that's where the installed kiwi lives`);
  mkdirSync(dir, { recursive: true });
  const first = self[0] ?? installed;
  put(join(dir, "kiwi"), ["#!/bin/sh", `if [ -x ${word(first)} ]; then exec ${self.map(word).join(" ")} "$@"; fi`, `exec ${word(installed)} "$@"`, ""].join("\n"));
  // On Windows the sh shim serves Git Bash; cmd.exe and PowerShell find kiwi.cmd through PATHEXT.
  if (platform === "win32") {
    const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
    put(join(dir, "kiwi.cmd"), ["@echo off", `if not exist ${q(first)} goto installed`, `${self.map(q).join(" ")} %*`, "exit /b %errorlevel%", ":installed", `${q(installed)} %*`, ""].join("\r\n"));
  }
  return dir;
}

function put(file: string, text: string): void {
  const tmp = `${file}.new-${process.pid}`;
  writeFileSync(tmp, text);
  chmodSync(tmp, 0o755);
  renameSync(tmp, file);
}

const HOST_SESSION = ["REX_", "CLAUDE_CODE_BRIDGE_", "CLAUDE_CODE_CHILD_", "CLAUDE_CODE_MESSAGING_", "CLAUDE_CODE_STARTER_"];

const hostSessionVar = (key: string): boolean => HOST_SESSION.some((p) => key.startsWith(p));

export function agentEnv(env: Record<string, string | undefined>, seat: Pick<HeadlessSeat, "alias" | "me" | "token" | "path">, shim: string): Record<string, string> {
  const dropped = new Set<string>(SESSION_MARKERS.filter((k) => !k.startsWith("KIWI_")));
  // On Windows names are case-blind, so an inherited "Path" would shadow the PATH set here.
  const otherPath = (k: string): boolean => process.platform === "win32" && k !== "PATH" && k.toUpperCase() === "PATH";
  const kept = Object.entries(env).flatMap(([k, v]) => (v === undefined || dropped.has(k) || hostSessionVar(k) || otherPath(k) ? [] : [[k, v] as const]));
  return { ...Object.fromEntries(kept), PATH: [shim, seat.path].filter(Boolean).join(delimiter), KIWI_CHANNEL: seat.alias, KIWI_AS: seat.me, [SEAT_TOKEN]: seat.token, [HEADLESS]: "1" };
}

export function backoff(quickEnds: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** Math.max(0, quickEnds - 1));
}

const logEvent = (e: AgentEvent): string => {
  switch (e.type) {
    case "started":
      return `session ${e.sessionId}${e.model ? ` (${e.model})` : ""}`;
    case "text":
      return `said: ${e.text.replace(/\s+/g, " ").slice(0, 400)}`;
    case "tool":
      return `tool: ${e.summary}`;
    case "own-turn":
      return "that was a turn of its own";
    case "turn-end":
      return e.ok ? "turn ended" : `turn failed: ${e.error ?? "unknown"}`;
    case "exit":
      return `exited ${e.code ?? "by signal"}${e.error ? `: ${e.error.slice(-400)}` : ""}`;
  }
};

const logOf = (me: string) => join(home(), "agents", "logs", `${me}.log`);

const tell = (s: ChannelSession, seat: HeadlessSeat, lead: string | null, text: string) =>
  Effect.exit(lead && lead !== seat.me ? s.send(text, { to: [lead] }) : s.send(text)).pipe(
    Effect.flatMap((sent) => (Exit.isSuccess(sent) ? Effect.void : say(`couldn't post that ${seat.me} is stuck: ${reason(Cause.squash(sent.cause))}`))),
  );

interface Live {
  busy: boolean;
  exited: boolean;
  lastAt: number;
  failed: boolean;
  session?: string;
  model?: string;
  told?: string;
  daemon: HeldListener;
  turns: TurnEnded[];
  said?: string;
  tools: number;
  limit?: string;
  busyTooLong?: boolean;
  worked?: boolean;
  harness: string;
}

const BUSY_EXITS = 3;

const busyText = (me: string, exits = 0): string =>
  exits
    ? `**${me} can't work right now.** The reason: it was busy with work it started itself, took no message and ended, ${exits} times in a row. Kiwi keeps starting it again. Its log: \`${logOf(me)}\``
    : `**${me} can't work right now.** The reason: busy for a long time with work it started itself, and it takes no messages meanwhile. Kiwi tries it a few more times.`;

const LIMIT_RE = /\b(quota|usage limit|rate limit|limit reached|out of credits|insufficient credits|credit balance|upgrade your (plan|subscription))\b/i;
const LIMIT_MAX = 300;

function limitOf(said: string | undefined): string | undefined {
  const text = said?.replace(/\s+/g, " ").trim();
  return text && text.length <= LIMIT_MAX && LIMIT_RE.test(text) ? text : undefined;
}

interface TurnEnded {
  session: string;
  at: number;
  ok: boolean;
  commit?: string;
  branch?: string;
  harness: string;
  model?: string;
  cost?: number;
  tokens?: number;
}

function gitLine(...args: string[]): string | undefined {
  try {
    // Bounded: this runs on the runner's loop, and a git that hangs must not freeze the runner (it then can't stop).
    const out = Bun.spawnSync(["git", ...args], { cwd: process.cwd(), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5_000 });
    const line = out.exitCode === 0 ? out.stdout.toString().trim() : "";
    return line || undefined;
  } catch {
    // No git on this computer: the turn is recorded without a commit.
    return undefined;
  }
}

function turnEnded(live: Live, ok: boolean, seat: HeadlessSeat, usage?: TurnUsage): void {
  if (!live.session) return;
  const commit = gitLine("rev-parse", "HEAD");
  const branch = commit ? gitLine("rev-parse", "--abbrev-ref", "HEAD") : undefined;
  const model = live.model ?? seat.model;
  live.turns.push({
    session: live.session,
    at: Date.now(),
    ok,
    harness: seat.provider,
    ...(model ? { model } : {}),
    ...(commit ? { commit } : {}),
    ...(branch && branch !== "HEAD" ? { branch } : {}),
    ...(usage?.cost !== undefined ? { cost: usage.cost } : {}),
    ...(usage?.tokens !== undefined ? { tokens: usage.tokens } : {}),
  });
}

const recordTurns = (s: ChannelSession, live: Live) =>
  Effect.gen(function* () {
    while (live.turns.length) {
      const t = live.turns[0]!;
      const body = t.commit ? `finished a turn in session ${t.session.slice(0, 8)} at ${t.commit.slice(0, 7)}` : `finished a turn in session ${t.session.slice(0, 8)}`;
      const sent = yield* Effect.exit(s.send(body, { kind: "event", ev: { op: "turn", ...t } }));
      if (Exit.isFailure(sent)) return;
      live.turns.shift();
    }
  });

function report(live: Live, state: Activity["state"], tool?: string): void {
  live.daemon.report({ state, since: Date.now(), harness: live.harness, ...(tool ? { tool } : {}), ...(live.model ? { model: live.model } : {}), ...(live.limit ? { limit: live.limit } : {}) });
}

function watch(agent: StartedAgent, live: Live, seat: HeadlessSeat): void {
  void (async () => {
    for await (const e of agent.events) {
      process.stderr.write(`${new Date().toISOString()} ${agent.provider}: ${logEvent(e)}\n`);
      live.lastAt = Date.now();
      if (e.type === "tool") {
        live.tools++;
        report(live, "working", e.name);
      }
      if (e.type === "text") live.said = e.text;
      if (e.type === "own-turn") {
        live.said = undefined;
        live.tools = 0;
      }
      if (e.type === "started") {
        live.session = e.sessionId;
        if (e.model) live.model = e.model;
        report(live, live.busy ? "working" : "idle");
        try {
          noteSession(seat.alias, seat.me, e.sessionId);
        } catch {
          // The list of runners can't be written now: a restart then starts a fresh session.
        }
      }
      if (e.type === "turn-end") {
        live.busy = false;
        live.failed = !e.ok;
        live.limit = live.tools ? undefined : limitOf(live.said);
        live.busyTooLong = seat.provider === "kimi" && e.error === BUSY_TOO_LONG;
        live.worked ||= e.ok;
        turnEnded(live, e.ok, seat, e.usage);
        report(live, "idle");
      }
      if (e.type === "exit") {
        live.exited = true;
        report(live, "unknown");
      }
    }
    live.exited = true;
  })();
}

export interface Stop {
  asked: boolean;
  afterTurn?: boolean;
}

export const runHeadless = (seat: HeadlessSeat, stop: Stop): Effect.Effect<void, unknown, Agent> =>
  Effect.gen(function* () {
    process.env[SEAT_TOKEN] = seat.token;
    yield* say(`taking ${seat.me}'s seat in ${seat.alias}`);
    yield* hold(seat);
    clearClaim(seat.alias, seat.me);
    yield* say(`holding ${seat.me} in ${seat.alias}; starting ${seat.provider}`);
    const daemon = yield* Effect.promise(() =>
      holdListener({ channel: seat.alias, agent: seat.me, kind: "runner", cwd: process.cwd(), harness: seat.provider, session: null, pid: process.pid, proc: null, marks: null }),
    );
    yield* say("told the daemon; opening the channel");
    yield* Effect.ensuring(
      serve(seat, stop, daemon),
      Effect.andThen(
        Effect.sync(() => daemon.close()),
        release(seat),
      ),
    );
  });

const dropSession = (seat: HeadlessSeat) =>
  Effect.sync(() => {
    try {
      forgetSession(seat.alias, seat.me);
    } catch {
      // The list of runners can't be written now: a revive tries the dead session once more, then drops it the same way.
    }
  });

const release = (seat: HeadlessSeat) =>
  Effect.suspend(() => {
    const change = releaseSeat(seat.alias, seat.me, seat.token);
    return say(change.kind === "changed" ? `released ${seat.me} in ${seat.alias}` : `${seat.me} in ${seat.alias} wasn't held by this runner`);
  });

const serve = (seat: HeadlessSeat, stop: Stop, daemon: HeldListener): Effect.Effect<void, unknown, Agent> =>
  Effect.gen(function* () {
    const shim = kiwiShim(join(home(), "agents", "bin"), selfArgv());
    const env = agentEnv(process.env, seat, shim);
    const stallMs = knob("KIWI_TURN_STALL_MS", STALL_MS);
    const renudgeMs = knob("KIWI_RENUDGE_MS", RENUDGE_MS);
    const rosterMs = knob("KIWI_ROSTER_MS", ROSTER_MS);
    const pollMs = knob("KIWI_POLL_MS", POLL_MS);
    const busyLimitMs = knob("KIWI_BUSY_LIMIT_MS", 0);
    let resume: string | undefined = sessionOf(seat.alias, seat.me);
    let quickEnds = 0;
    let stalls = { key: null as string | null, count: 0 };
    let limitTold: string | null = null;
    let busyTold = false;
    let busyExits = 0;
    let waitingSince: number | undefined;
    if (resume) yield* say(`resuming session ${resume}`);
    const done = () => stop.asked || !!stop.afterTurn;
    let started = false;
    while (!done()) {
      let opened: { s: ChannelSession; seen: Seen } | null = null;
      let bootFails = 0;
      while (!done() && !opened) {
        const step = yield* Effect.exit(
          Effect.gen(function* () {
            yield* hold(seat);
            const s = yield* openSession(seat.alias, seat.cfg, seat.me);
            const seen = yield* look(s);
            return { s, seen };
          }),
        );
        if (Exit.isSuccess(step)) {
          if (bootFails > 0) yield* say(`reached the relay again`);
          opened = step.value;
          break;
        }
        const err = Cause.squash(step.cause);
        if (isFatal(err)) return yield* Effect.fail(err);
        bootFails++;
        if (bootFails === 1) yield* say(`can't reach the relay (${reason(err)}); retrying`);
        yield* sleepWhile(retryDelay(bootFails), () => !done());
      }
      if (!opened) break;
      const { s } = opened;
      let { seen } = opened;
      if (!started && seen.state.facts.has(endedKey(seat.me))) {
        const cleared = yield* Effect.exit(s.delFact(endedKey(seat.me)));
        if (Exit.isFailure(cleared)) yield* say(`couldn't clear its end: ${reason(Cause.squash(cleared.cause))}`);
      }
      started = true;
      const first = nudge(seen, seat.me, null);
      let last = first.key;
      let heard = seen.forMe;
      const brief = resume
        ? [RESTARTED(seen.state.lead === seat.me), first.text].filter(Boolean).join("\n\n")
        : briefText(seen.state, seat.me, seat.alias, first.text, Date.now(), "kiwi", process.env.KIWI_ROLE || undefined, yield* s.startMessages((yield* s.state()).messages, seen.state));
      const agent = startAgent({
        provider: seat.provider,
        bin: seat.bin,
        cwd: process.cwd(),
        brief,
        permission: "bypass",
        env,
        ...(seat.model ? { model: seat.model } : {}),
        ...(seat.effort ? { effort: seat.effort } : {}),
        ...(resume ? { resume } : {}),
        ...(waitingSince ? { waitingSince } : {}),
        ...(busyLimitMs ? { busyLimitMs } : {}),
      });
      const live: Live = { busy: true, exited: false, lastAt: Date.now(), failed: false, daemon, turns: [], tools: 0, harness: canonicalHarness(seat.provider) ?? seat.provider };
      report(live, "working");
      watch(agent, live, seat);
      const began = Date.now();
      let stalled = false;
      const stopAgent = Effect.suspend(() => (live.exited ? Effect.void : Effect.promise(() => agent.stop()).pipe(Effect.flatMap((code) => say(`stopped ${seat.provider} (${code ?? "signal"})`)))));
      const pollLoop = Effect.gen(function* () {
        let outage = 0;
        let nextPollAt = 0;
        let tries = 0;
        let renudgeAt: number | null = null;
        let rosterAt = Date.now();
        const quitting = () => stop.asked || (!!stop.afterTurn && !live.busy);
        while (!quitting() && !live.exited) {
          yield* sleepWhile(pollMs, () => !quitting() && !live.exited);
          if (quitting() || live.exited) continue;
          if (live.model && live.model !== live.told) {
            live.told = live.model;
            yield* Effect.ignoreCause(s.refreshCard({ ...detectCard(), harness: live.harness }, { model: live.model }));
          }
          if (live.busy) {
            const quiet = Date.now() - Math.max(live.lastAt, agent.lastActivity());
            if (quiet < stallMs) continue;
            yield* say(`${seat.provider} gave no sign of life for ${Math.round(quiet / 1000)}s in a turn; restarting it`);
            stalled = true;
            return;
          }
          if (outage > 0 && Date.now() < nextPollAt) continue;
          const step = yield* Effect.exit(
            Effect.gen(function* () {
              yield* hold(seat);
              if (Date.now() - rosterAt >= rosterMs) {
                yield* s.members(true);
                rosterAt = Date.now();
              }
              return yield* look(s);
            }),
          );
          if (Exit.isFailure(step)) {
            const err = Cause.squash(step.cause);
            if (isFatal(err)) return yield* Effect.fail(err);
            outage++;
            if (outage === 1) yield* say(`can't reach the relay (${reason(err)}); keeping ${seat.provider} alive and retrying`);
            nextPollAt = Date.now() + retryDelay(outage);
            continue;
          }
          if (outage > 0) {
            yield* say(`reached the relay again`);
            outage = 0;
          }
          seen = step.value;
          yield* recordTurns(s, live);
          if (live.busyTooLong && !busyTold) yield* tell(s, seat, seen.state.lead, busyText(seat.me));
          busyTold = !!live.busyTooLong;
          if (seen.forMe !== heard) yield* say(`${seen.forMe} unread for ${seat.me}`);
          heard = seen.forMe;
          const next = nudge(seen, seat.me, last);
          const stuck = !next.text && next.key !== null && next.key === last && (live.failed || seen.forMe > 0);
          last = next.key;
          if (next.text) {
            tries = 0;
            renudgeAt = null;
          } else if (!stuck) {
            tries = 0;
            renudgeAt = null;
            continue;
          } else if (live.limit) {
            const key = live.limit.replace(/\d+/g, "#");
            if (limitTold !== key) {
              limitTold = key;
              yield* say(`${seat.provider} is out of quota or rate limited; not nudging ${seat.me} until something new comes in`);
              yield* tell(s, seat, seen.state.lead, `**${seat.me} can't work right now.** Its ${seat.provider} says: “${live.limit}” Kiwi stops nudging it until something new comes in.`);
            }
            tries = RENUDGE_LIMIT + 1;
            continue;
          } else if (tries >= RENUDGE_LIMIT) {
            if (tries > RENUDGE_LIMIT) continue;
            tries++;
            yield* say(`nudged ${seat.me} ${RENUDGE_LIMIT} times on the same work; waiting for something new`);
            yield* tell(
              s,
              seat,
              seen.state.lead,
              `**${seat.me} is stuck.** It was nudged ${RENUDGE_LIMIT} times and the work didn't move (${live.failed ? "its last turn failed" : `${seen.forMe} still unread`}). Kiwi stops nudging it until something new comes in. Its log: \`${logOf(seat.me)}\``,
            );
            continue;
          } else if (renudgeAt === null) {
            renudgeAt = Date.now() + renudgeDelay(tries, renudgeMs);
            continue;
          } else if (Date.now() < renudgeAt) continue;
          const text = next.text ?? nudge(seen, seat.me, null).text;
          if (!text) continue;
          if (!next.text) {
            tries++;
            renudgeAt = null;
            yield* say(`${live.failed ? "the last turn failed" : `${seen.forMe} still unread`}; nudging ${seat.me} again`);
          }
          if (!live.limit) limitTold = null;
          live.busy = true;
          live.failed = false;
          live.said = undefined;
          live.tools = 0;
          live.limit = undefined;
          live.lastAt = Date.now();
          report(live, "working");
          agent.send(text);
          const ran = scheduledRun(last);
          if (ran) {
            const marked = yield* Effect.exit(s.setFact(`${RAN_FACT}${ran.name}`, ran.id));
            if (Exit.isFailure(marked)) yield* say(`couldn't mark scheduled task ${ran.name} as run: ${reason(Cause.squash(marked.cause))}`);
          }
        }
      });
      yield* Effect.ensuring(pollLoop, stopAgent.pipe(Effect.andThen(Effect.ignoreCause(recordTurns(s, live).pipe(Effect.timeout(FLUSH_MS))))));
      if (done()) break;
      waitingSince = agent.waitingSince?.();
      busyExits = waitingSince === undefined ? 0 : live.worked ? 1 : busyExits + 1;
      if (!busyTold && (live.busyTooLong || busyExits >= BUSY_EXITS)) {
        busyTold = true;
        yield* tell(s, seat, seen.state.lead, busyText(seat.me, live.busyTooLong ? 0 : busyExits));
      }
      const dead = !live.session && resume !== undefined && !stalled;
      if (live.session) resume = live.session;
      if (stalled) {
        stalls = stalls.key === last ? { key: last, count: stalls.count + 1 } : { key: last, count: 1 };
        if (stalls.count >= STALL_LIMIT) {
          yield* say(`${seat.provider} hung ${stalls.count} times on the same work; not restarting it until something new comes in`);
          yield* tell(
            s,
            seat,
            seen.state.lead,
            `**${seat.me} is stuck.** Its ${seat.provider} hung ${stalls.count} times on the same work, so Kiwi stopped restarting it. It starts again when something new comes in. Its log: \`${logOf(seat.me)}\``,
          );
          while (!done()) {
            yield* sleepWhile(pollMs, () => !done());
            const step = yield* Effect.exit(look(s));
            if (Exit.isSuccess(step) && nudge(step.value, seat.me, null).key !== stalls.key) break;
          }
          stalls = { key: null, count: 0 };
          quickEnds = 0;
          if (done()) break;
          continue;
        }
      } else stalls = { key: null, count: 0 };
      quickEnds = Date.now() - began < QUICK_END_MS ? quickEnds + 1 : 0;
      if (resume && (dead || quickEnds >= FRESH_AFTER)) {
        yield* say(dead ? `${seat.provider} couldn't resume ${resume}; dropping it` : `${seat.provider} ended ${quickEnds} times in a row; dropping ${resume}`);
        resume = undefined;
        yield* dropSession(seat);
      }
      const pause = backoff(quickEnds);
      yield* say(`${seat.provider} ended; starting it again in ${Math.round(pause / 1000)}s${resume ? `, resuming ${resume}` : ", in a fresh session"}`);
      yield* sleepWhile(pause, () => !done());
    }
  });
