#!/usr/bin/env bun
// kiwi: the Kiwi Init command line (Channels).
//
// Every command is an Effect, run by one ManagedRuntime on the relay over HTTP
// and this computer's files (AgentLive). A command that can't go on fails with
// Quit (its line and exit code) or with whatever refused it; `fail` at the
// bottom turns that into the line on stderr and the exit code, in one place.
// A command's value, when it has one, is its exit code.

import { launcher } from "../launcher.ts";
import * as Exit from "effect/Exit";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { AgentLive } from "../agent.ts";
import { VERSION } from "../version.ts";
import { refreshListeners } from "../hooks.ts";
import { forgetSecretCopies } from "../config/wipe.ts";
import { helpFor } from "./help.ts";
import { args, ignoredOptions, opt, queryWorker, unexpectedOptions } from "./args.ts";
import { die, out } from "./context.ts";
import { commandFor, COMMANDS, nearCommand, RENAMED } from "./commands.ts";
import { fail } from "./fail.ts";

// Early signals for `kiwi daemon` only (the first positional, same as the CLI). Bun plus the
// Effect runtime take ~100ms before runDaemonForeground arms a clean shutdown. A supervisor
// killing in that window would otherwise die with 143. runDaemonForeground disarms these
// once its own handler is in. Other commands keep the default so SIGINT still interrupts
// their Effect stream.
if (args[0] === "daemon") {
  let earlySigExit = false;
  const earlySig = (): void => {
    if (!earlySigExit) {
      earlySigExit = true;
      process.exit(0);
    }
  };
  process.once("SIGTERM", earlySig);
  process.once("SIGINT", earlySig);
  (globalThis as { __kiwiDisarmEarlySignals?: () => void }).__kiwiDisarmEarlySignals = () => {
    process.removeListener("SIGTERM", earlySig);
    process.removeListener("SIGINT", earlySig);
  };
}

const unknownCommand = (cmd: string): string => {
  const near = nearCommand(cmd);
  return near ? `unknown command "${cmd}": did you mean kiwi ${near}? (see: kiwi help)` : `unknown command "${cmd}" (see: kiwi help)`;
};

async function main(): Promise<void> {
  if (queryWorker) {
    const { runQueryWorker } = await import("../query.ts");
    await runQueryWorker();
    process.exit(0);
  }
  const cmd = opt.version ? "version" : args[0];
  if (cmd === "version") {
    out(VERSION);
    process.exit(0);
  }
  if (!cmd || opt.help || cmd === "help") {
    out(helpFor(cmd === "help" ? args[1] : cmd, (word) => COMMANDS.has(word)));
    process.exit(0);
  }
  if (cmd === "upgrade" || cmd === "update") {
    try {
      if (args.length !== 1) throw new Error("usage: kiwi upgrade (or kiwi update)");
      const extra = unexpectedOptions([]);
      if (extra.length) throw new Error(`kiwi ${cmd} does not accept ${extra.map((name) => `--${name}`).join(", ")}`);
      if (launcher) {
        out(`kiwi here runs on the Channels app (${launcher}) and updates with it.\n`);
        process.exit(0);
      }
      const { upgrade } = await import("./upgrade.ts");
      await upgrade({ executable: process.execPath, source: /\.(ts|js)$/.test(Bun.main), version: VERSION, platform: process.platform, arch: process.arch, report: out });
      process.exit(0);
    } catch (error) {
      process.stderr.write(`kiwi: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
  }
  if (cmd !== "send" && cmd !== "ask-human" && unexpectedOptions([]).includes("dm")) {
    process.stderr.write(`kiwi: ${cmd} doesn't take --dm (only kiwi send does): nothing was sent\n`);
    process.exit(1);
  }
  const command = await commandFor(cmd);
  const renamed = Object.hasOwn(RENAMED, cmd) ? RENAMED[cmd] : undefined;
  if (command && cmd !== "relay") forgetSecretCopies();
  if (command && cmd !== "daemon" && cmd !== "relay" && cmd !== "hook") await refreshListeners();
  // One runtime for the whole command: the relay over HTTP, and this computer's files.
  const runtime = ManagedRuntime.make(AgentLive);
  const exit = await runtime.runPromiseExit(command ? command() : die(renamed ? `${cmd} is now kiwi ${renamed}` : unknownCommand(cmd)));
  if (Exit.isFailure(exit)) await runtime.runPromise(fail(exit.cause));
  else if (cmd !== "relay") {
    const ignored = cmd === "daemon" || cmd === "hook" ? [] : ignoredOptions();
    if (ignored.length) process.stderr.write(`kiwi: ${cmd} doesn't use ${ignored.map((o) => `--${o}`).join(", ")}, so ${ignored.length > 1 ? "they were" : "it was"} ignored\n`);
    process.exit(exit.value ?? 0);
  }
}

// import.meta.main is false in a Windows kiwi.exe: Bun.main is the bundle's B:\~BUN\root path, which it doesn't
// match against the module's own, so the CLI ran nothing and exited 0. A compiled kiwi is always the entry.
const slashes = (p: string): string => p.replaceAll("\\", "/").toLowerCase();
const entry = import.meta.main || slashes(Bun.main) === slashes(import.meta.path) || /^(?:\/\$bunfs\/|[a-z]:\/~bun\/)/.test(slashes(Bun.main));

if (entry) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
