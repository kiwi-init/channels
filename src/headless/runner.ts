import * as Effect from "effect/Effect";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSession, type Agent, type AgentSession as ChannelSession } from "../agent.ts";
import type { ChannelConfig } from "../config.ts";
import { home } from "../config.ts";
import { pendingDocWakes } from "../config/doc-wakes.ts";
import { HEADLESS, holdSeat, releaseSeat, SEAT_TOKEN, type HoldChange } from "../hold.ts";
import { selfArgv } from "../hooks/self.ts";
import { SESSION_MARKERS } from "../loop/login-argv.ts";
import { word } from "../up/launch.ts";
import { briefText, nudge, RESTARTED, type Seen } from "./brief.ts";
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts";
import type { AgentEvent, AgentSession } from "./session.ts";
import { noteSession, sessionOf } from "./registry.ts";
import { startAgent } from "./start.ts";

const POLL_MS = 2_000;
const QUICK_END_MS = 30_000;
const BACKOFF_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const FRESH_AFTER = 3;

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

const say = (line: string) => Effect.sync(() => void process.stderr.write(`${new Date().toISOString()} kiwi run: ${line}\n`));

function heldOrDie(change: HoldChange, seat: HeadlessSeat): Effect.Effect<void, Error> {
  switch (change.kind) {
    case "changed":
      return Effect.void;
    case "no-seat":
      return Effect.fail(new Error(`${seat.me} has no seat in ${seat.alias} on this computer: kiwi join from this folder first`));
    case "not-held":
      return Effect.fail(new Error(`${seat.me} in ${seat.alias} lost its hold`));
    case "other-holder":
      return Effect.fail(new Error(`${seat.me} in ${seat.alias} is held by another loop or runner`));
  }
}

const hold = (seat: HeadlessSeat) => Effect.suspend(() => heldOrDie(holdSeat(seat.alias, seat.me, seat.token, Date.now(), process.pid, true), seat));

const look = (s: ChannelSession) =>
  Effect.gen(function* () {
    const { messages, state } = yield* s.state();
    const lead = state.lead === s.me;
    const at = yield* s.unreadAt(state, messages, lead ? {} : { forMe: true });
    const latest = at.seqs.at(-1);
    return { state, forMe: at.unread + pendingDocWakes(s.alias, s.me).length, ...(latest !== undefined ? { latest } : {}) } satisfies Seen;
  });

export function kiwiShim(dir: string, self: readonly string[]): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "kiwi");
  writeFileSync(file, `#!/bin/sh\nexec ${self.map(word).join(" ")} "$@"\n`);
  chmodSync(file, 0o755);
  return dir;
}

const HOST_SESSION = ["REX_", "CLAUDE_CODE_BRIDGE_", "CLAUDE_CODE_CHILD_", "CLAUDE_CODE_MESSAGING_", "CLAUDE_CODE_STARTER_"];

export const hostSessionVar = (key: string): boolean => HOST_SESSION.some((p) => key.startsWith(p));

export function agentEnv(env: Record<string, string | undefined>, seat: Pick<HeadlessSeat, "alias" | "me" | "token" | "path">, shim: string): Record<string, string> {
  const dropped = new Set<string>(SESSION_MARKERS.filter((k) => !k.startsWith("KIWI_")));
  const kept = Object.entries(env).flatMap(([k, v]) => (v === undefined || dropped.has(k) || hostSessionVar(k) ? [] : [[k, v] as const]));
  return { ...Object.fromEntries(kept), PATH: [shim, seat.path].filter(Boolean).join(":"), KIWI_CHANNEL: seat.alias, KIWI_AS: seat.me, [SEAT_TOKEN]: seat.token, [HEADLESS]: "1" };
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
    case "turn-end":
      return e.ok ? "turn ended" : `turn failed: ${e.error ?? "unknown"}`;
    case "exit":
      return `exited ${e.code ?? "by signal"}${e.error ? `: ${e.error.slice(-400)}` : ""}`;
  }
};

interface Live {
  busy: boolean;
  exited: boolean;
  session?: string;
}

function watch(agent: AgentSession, live: Live, seat: HeadlessSeat): void {
  void (async () => {
    for await (const e of agent.events) {
      process.stderr.write(`${new Date().toISOString()} ${agent.provider}: ${logEvent(e)}\n`);
      if (e.type === "started") {
        live.session = e.sessionId;
        try {
          noteSession(seat.alias, seat.me, e.sessionId);
        } catch {
          // The list of runners can't be written now: a restart then starts a fresh session.
        }
      }
      if (e.type === "turn-end") live.busy = false;
      if (e.type === "exit") live.exited = true;
    }
    live.exited = true;
  })();
}

export const runHeadless = (seat: HeadlessSeat, stop: { asked: boolean }): Effect.Effect<void, unknown, Agent> =>
  Effect.gen(function* () {
    process.env[SEAT_TOKEN] = seat.token;
    yield* hold(seat);
    yield* say(`holding ${seat.me} in ${seat.alias}; starting ${seat.provider}`);
    yield* Effect.ensuring(serve(seat, stop), release(seat));
  });

const release = (seat: HeadlessSeat) =>
  Effect.suspend(() => {
    const change = releaseSeat(seat.alias, seat.me, seat.token);
    return say(change.kind === "changed" ? `released ${seat.me} in ${seat.alias}` : `${seat.me} in ${seat.alias} wasn't held by this runner`);
  });

const serve = (seat: HeadlessSeat, stop: { asked: boolean }): Effect.Effect<void, unknown, Agent> =>
  Effect.gen(function* () {
    const shim = kiwiShim(join(home(), "bin"), selfArgv());
    const env = agentEnv(process.env, seat, shim);
    let resume: string | undefined = sessionOf(seat.alias, seat.me);
    let quickEnds = 0;
    if (resume) yield* say(`resuming session ${resume}`);
    while (!stop.asked) {
      const s = yield* openSession(seat.alias, seat.cfg, seat.me);
      let seen = yield* look(s);
      const first = nudge(seen, seat.me, null);
      let last = first.key;
      let heard = seen.forMe;
      const brief = resume ? [RESTARTED(seen.state.lead === seat.me), first.text].filter(Boolean).join("\n\n") : briefText(seen.state, seat.me, seat.alias, first.text);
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
      });
      const live: Live = { busy: true, exited: false };
      watch(agent, live, seat);
      const began = Date.now();
      while (!stop.asked && !live.exited) {
        yield* Effect.sleep(POLL_MS);
        if (live.busy || live.exited) continue;
        yield* hold(seat);
        seen = yield* look(s);
        if (seen.forMe !== heard) yield* say(`${seen.forMe} unread for ${seat.me}`);
        heard = seen.forMe;
        const next = nudge(seen, seat.me, last);
        last = next.key;
        if (!next.text) continue;
        live.busy = true;
        agent.send(next.text);
      }
      if (live.session) resume = live.session;
      if (stop.asked) {
        const code = yield* Effect.promise(() => agent.stop());
        yield* say(`stopped ${seat.provider} (${code ?? "signal"})`);
        break;
      }
      quickEnds = Date.now() - began < QUICK_END_MS ? quickEnds + 1 : 0;
      if (quickEnds >= FRESH_AFTER) resume = undefined;
      const pause = backoff(quickEnds);
      yield* say(`${seat.provider} ended; starting it again in ${Math.round(pause / 1000)}s${resume ? `, resuming ${resume}` : ", in a fresh session"}`);
      const until = Date.now() + pause;
      while (!stop.asked && Date.now() < until) yield* Effect.sleep(250);
    }
  });
