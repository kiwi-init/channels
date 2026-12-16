import * as Effect from "effect/Effect";
import { appendFileSync, mkdirSync, writeSync } from "node:fs";
import { delimiter, join } from "node:path";
import { home } from "../../config.ts";
import { decodeJoinCode } from "@kiwi/core/crypto.ts";
import { isSpawnHarness, spawnHarnessFlag, spawnHarnessWords } from "@kiwi/core/spawn-harnesses.ts";
import { HEADLESS, newSeatToken, SEAT_TOKEN } from "../../hold.ts";
import { clearStop, forgetRunner, keepRunner, readRunners, revive, stopAsked, stopRunner } from "../../headless/registry.ts";
import { runHeadless, type Stop } from "../../headless/runner.ts";
import { loginPath } from "../../login-shell.ts";
import { SESSION_MARKERS } from "../../loop/login-argv.ts";
import { PROVIDERS, whichProgram } from "../../headless/providers.ts";
import { args, opt } from "../args.ts";
import { type Command, config, die, keepDaemon, out } from "../context.ts";
import { seatNamed } from "./seat.ts";

const USAGE = `usage: kiwi run [--harness ${spawnHarnessFlag()}] [--model ID] [--effort LEVEL] (from the seat's folder) · kiwi run --revive · kiwi run --stop · kiwi run --switch HARNESS [--model ID]`;

/** A line in the runner's log for each step before it holds its seat, so a runner stuck early says where. */
// TEMPORARY (Windows footprint leg): the runner's stderr stays empty there, so each step also
// lands in a file of its own until we know where it stops.
const trace = (line: string): void => {
  if (process.platform !== "win32") return;
  try {
    const dir = join(home(), "agents", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `run-${process.pid}.trace`), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Nowhere to write: the trace goes unsaid.
  }
};
trace(`kiwi run loaded: ${process.argv.slice(2).join(" ")}`);

/** Where a Windows `kiwi run` started by `kiwi spawn` finds the join to run before it starts: the argv, as JSON. */
export const JOIN_FIRST = "KIWI_JOIN_FIRST";

/** Runs the join `kiwi spawn` handed over, as /bin/sh runs it before the run elsewhere. Its exit code, or null when there was none. */
export function joinFirst(env: Record<string, string | undefined> = process.env): number | null {
  const raw = env[JOIN_FIRST];
  delete env[JOIN_FIRST];
  if (!raw) return null;
  const argv = JSON.parse(raw) as unknown;
  if (!Array.isArray(argv) || !argv.length || !argv.every((w) => typeof w === "string")) return 2;
  const r = Bun.spawnSync(argv, { stdio: ["ignore", "inherit", "inherit"], env, windowsHide: true });
  return r.exitCode ?? 1;
}

const step = (line: string): void => {
  trace(line);
  // Written at once: a runner that blocks after this line must still have said it.
  try {
    writeSync(2, `${new Date().toISOString()} kiwi run: ${line}\n`);
  } catch {
    // No stderr to write to: the step goes unsaid.
  }
};

const joinedAlias = (code: string) =>
  Effect.gen(function* () {
    const roomId = roomOf(code);
    if (!roomId) return yield* die(`${USAGE}: --code takes the project's join code (mc2-…)`);
    const alias = Object.entries((yield* config).channels).find(([, c]) => c.roomId === roomId)?.[0];
    return alias ?? (yield* die("that join code is to a channel this computer hasn't joined"));
  });

function roomOf(code: string): string | null {
  try {
    return decodeJoinCode(code.trim()).roomId;
  } catch {
    // Not a join code: the caller says what --code takes.
    return null;
  }
}

const stopOne = Effect.gen(function* () {
  if (opt.code && !opt.as) return yield* die(`${USAGE}: kiwi run --stop --code CODE needs --as HANDLE`);
  const { alias, name } = opt.code && opt.as ? { alias: yield* joinedAlias(opt.code), name: opt.as } : yield* seatNamed;
  const cfg = yield* config;
  const how = yield* Effect.promise(() => stopRunner(cfg, alias, name));
  if (opt.json) return out(JSON.stringify({ handle: name, alias, stopped: how }));
  if (how === "not-running") return out(`${name} in ${alias} isn't running`);
  out(how === "stopped" ? `stopped ${name} in ${alias}` : `asked ${name} in ${alias} to stop; it's still finishing`);
});

const switchOne = Effect.gen(function* () {
  const harness = opt.switch ?? "";
  if (!isSpawnHarness(harness)) return yield* die(`${USAGE}: kiwi run --switch takes ${spawnHarnessWords()}, not ${harness || "nothing"}`);
  if (opt.code && !opt.as) return yield* die(`${USAGE}: kiwi run --switch --code CODE needs --as HANDLE`);
  const { alias, name } = opt.code && opt.as ? { alias: yield* joinedAlias(opt.code), name: opt.as } : yield* seatNamed;
  const was = readRunners().find((e) => e.alias === alias && e.as === name);
  if (!was) return yield* die(`${name} in ${alias} isn't started by kiwi run on this computer, so it can't switch harness here`);
  const path = yield* Effect.promise(() => loginPath());
  if (!whichProgram(harness, [process.env.PATH ?? "", path])) return yield* die(`${PROVIDERS[harness].programs.join(" or ")} isn't on your login shell's PATH`);
  yield* keepDaemon;
  const cfg = yield* config;
  const how = yield* Effect.promise(() => stopRunner(cfg, alias, name));
  const model = opt.model && opt.model !== "default" ? opt.model : undefined;
  keepRunner({ alias, as: name, dir: was.dir, harness, ...(model ? { model } : {}), ...(opt.effort ? { effort: opt.effort } : {}) });
  const started = how === "stopping" ? false : revive().started.includes(`${alias}/${name}`);
  if (opt.json) return out(JSON.stringify({ handle: name, alias, harness, started }));
  out(started ? `${name} in ${alias} now runs on ${harness}` : `${name} in ${alias} switches to ${harness} once its turn ends`);
});

const reviveAll = Effect.gen(function* () {
  yield* keepDaemon;
  const r = revive();
  if (opt.json) return out(JSON.stringify(r));
  out(r.started.length ? `started again: ${r.started.join(", ")}` : "every agent here is running");
});

export const runCommands: Record<string, Command> = {
  run: () =>
    Effect.gen(function* () {
      trace("kiwi run started its command");
      if (args[1] !== undefined) return yield* die(USAGE);
      const joined = joinFirst();
      if (joined !== null) step(`kiwi join exited ${joined}`);
      if (joined !== null && joined !== 0) return yield* die(`kiwi join failed (exit ${joined}), so ${opt.as ?? "the agent"} can't run`);
      if (opt.revive) return yield* reviveAll;
      if (opt.stop) return yield* stopOne;
      if (opt.switch !== undefined) return yield* switchOne;
      const harness = opt.harness ?? "claude";
      if (!isSpawnHarness(harness)) return yield* die(`${USAGE}: kiwi run starts ${spawnHarnessWords()}, not ${harness}`);
      for (const key of SESSION_MARKERS) if (!key.startsWith("KIWI_") || key === HEADLESS) delete process.env[key];
      step(`looking for ${harness}`);
      const path = yield* Effect.promise(() => loginPath());
      const bin = whichProgram(harness, [process.env.PATH ?? "", path]);
      if (!bin) return yield* die(`${PROVIDERS[harness].programs.join(" or ")} isn't on your login shell's PATH`);
      step(`found ${harness} at ${bin}`);
      const { alias, name } = opt.code && opt.as ? { alias: yield* joinedAlias(opt.code), name: opt.as } : yield* seatNamed;
      const cfg = (yield* config).channels[alias];
      if (!cfg) return yield* die(`unknown channel "${alias}" (see: kiwi channels)`);
      step(`${name} in ${alias}: waiting for the daemon`);
      yield* keepDaemon;
      step("the daemon is up");
      const stop: Stop = { asked: false };
      const forget = () => {
        try {
          forgetRunner(alias, name);
        } catch {
          // The list of runners can't be written now: the daemon may start this agent again.
        }
      };
      for (const signal of ["SIGTERM", "SIGHUP"] as const) process.on(signal, () => void (stop.asked = true));
      // Windows has no SIGUSR2 to listen for.
      if (process.platform !== "win32") process.on("SIGUSR2", () => void (stop.afterTurn = true));
      process.on("SIGINT", () => void ((stop.asked = true), forget()));
      // Windows: a stop comes as a file (askStop), read every second.
      clearStop(alias, name);
      const asking =
        process.platform === "win32"
          ? setInterval(() => {
              const how = stopAsked(alias, name);
              if (how === "now") stop.asked = true;
              if (how === "after-turn") stop.afterTurn = true;
            }, 1_000)
          : null;
      asking?.unref();
      const model = opt.model && opt.model !== "default" ? opt.model : undefined;
      const token = process.env[SEAT_TOKEN] || newSeatToken();
      step("noting the runner");
      keepRunner({ alias, as: name, dir: process.cwd(), harness, ...(model ? { model } : {}), ...(opt.effort ? { effort: opt.effort } : {}) });
      yield* runHeadless(
        {
          alias,
          cfg,
          me: name,
          token,
          provider: harness,
          bin,
          path: [process.env.PATH, path].filter(Boolean).join(delimiter),
          ...(model ? { model } : {}),
          ...(opt.effort ? { effort: opt.effort } : {}),
        },
        stop,
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (asking) clearInterval(asking);
            clearStop(alias, name);
          }),
        ),
      );
    }),
};
