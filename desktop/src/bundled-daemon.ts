import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import { certifyMachine } from "@kiwi/core/person.ts";
import type { ComputerView } from "./bridge.ts";
import { compareVersions } from "@kiwi/core/versions.ts";
import { appBun, cliPath, ensureOnPath, keepCli, versioned, type KeptCli } from "./cli.ts";
import { logMainLine } from "./main-log.ts";
import {
  daemonAdopt,
  daemonHello,
  daemonSocketPath,
  daemonStop,
  daemonUnpair,
  kiwiHome,
  liveDaemonPid,
  noteDaemon,
  probeDaemon,
  readDaemonLock,
  spawnDaemon,
  trimDaemonLog,
  type HelloResult,
} from "./daemon-client.ts";
import { keepAlive, startOutcome } from "./daemon-keeper.ts";
import { host } from "./host.ts";
import { publicPerson } from "./guard.ts";
import { keepVtLibrary, keepTmux } from "./own-tools.ts";
import { vtLibraryFile } from "@kiwi/core/node/own-tools.ts";
import { requirePerson, store, upsertComputer } from "./store.ts";

function bundledKiwi(): string {
  const exe = process.platform === "win32" ? "kiwi.exe" : "kiwi";
  // The Rust CLI (channels[.exe].zst) when the app carries it, else the TypeScript kiwi.
  const rust = process.platform === "win32" ? "channels.exe" : "channels";
  for (const name of [`${rust}.zst`, `${exe}.zst`, "kiwi.js", exe]) {
    const fromPkg = path.join(host().app.path("resources"), name);
    if (host().app.packaged() && fs.existsSync(fromPkg)) return fromPkg;
  }
  const fromRepo = path.join(__dirname, "..", "..", "dist", exe);
  if (fs.existsSync(fromRepo)) return fromRepo;
  throw new Error("the bundled kiwi binary is missing (repo root `bun run build` makes dist/kiwi)");
}

function bundled(name: string): string | null {
  if (process.platform === "win32") return null;
  const file = host().app.packaged() ? path.join(host().app.path("resources"), name) : path.join(__dirname, "..", "..", "dist", name);
  return fs.existsSync(file) ? file : null;
}

async function keepOwnTools(): Promise<void> {
  const tmux = bundled("tmux");
  if (tmux) await keepTmux(tmux, kiwiHome()).catch((e: unknown) => noteDaemon(`the app's tmux wasn't placed in ${kiwiHome()}: ${(e as Error).message}`));
  const vt = bundled(vtLibraryFile());
  if (vt) await keepVtLibrary(vt, kiwiHome()).catch((e: unknown) => noteDaemon(`the app's libkiwi-vt wasn't placed in ${kiwiHome()}: ${(e as Error).message}`));
}

async function runnableKiwi(): Promise<string> {
  const bundled = bundledKiwi();
  if (!bundled.endsWith(".zst") && !bundled.endsWith(".js")) return bundled;
  // The one copy: the versions folder the installed kiwi links into. The per-version copies an older
  // app kept in its data folder (bin/kiwi-<version>, ~115 MB each) go.
  void fs.promises.rm(path.join(host().app.path("data"), "bin"), { recursive: true, force: true }).catch(() => undefined);
  return versioned(bundled, host().app.version(), undefined, appBun());
}

const LOG_TRIM_EVERY_MS = 10 * 60_000;

let kiwiBin: { path: string; version: string } | null = null;

let ownCliPlaced: Promise<void> = Promise.resolve();

export async function kiwiCli(): Promise<string> {
  await ownCliPlaced;
  return kiwiBin?.path ?? (await runnableKiwi());
}

const outdated = (hello: HelloResult): boolean => !!kiwiBin && compareVersions(hello.version, kiwiBin.version) < 0;

interface DaemonAttempt {
  spawned: boolean;
  hello: HelloResult | null;
}

let starting: Promise<DaemonAttempt> | null = null;

function attemptDaemon(): Promise<DaemonAttempt> {
  starting ??= startDaemon().finally(() => {
    starting = null;
  });
  return starting;
}

async function ensureDaemon(): Promise<HelloResult | null> {
  return (await attemptDaemon()).hello;
}

async function startDaemon(): Promise<DaemonAttempt> {
  await ownCliPlaced;
  const home = kiwiHome();
  const probe = await probeDaemon(home);
  const running = probe.kind === "hello" ? probe.hello : null;
  if (running && !outdated(running)) return { spawned: false, hello: running };
  const held = (probe.kind === "silent" || probe.kind === "unusable") && liveDaemonPid(home) !== null;
  if (held && probe.kind === "unusable") return { spawned: false, hello: null };
  if (running) {
    await daemonStop(home);
    for (let i = 0; i < 20 && (await daemonHello(home, 500)); i++) await new Promise((r) => setTimeout(r, 250));
  }
  const spawned = !held && spawnDaemon(kiwiBin?.path ?? (await runnableKiwi()), home, store.relayUrl);
  const until = Date.now() + 10_000;
  for (;;) {
    const hello = await daemonHello(home);
    if (hello && !outdated(hello)) return { spawned, hello };
    if (Date.now() > until) {
      if (hello) noteDaemon(`an older daemon (${hello.version}) was asked to stop and still answers; Channels ${kiwiBin?.version ?? ""} keeps asking it to give way`);
      return { spawned, hello: null };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

type ListComputer = (m: { pk: string; xpk: string; label: string }) => Promise<DeviceLink[] | null>;

export async function adoptDaemon(listComputer: ListComputer): Promise<ComputerView> {
  const who = publicPerson(store.person) ?? store.enrolled ?? null;
  if (!who) throw new Error("make your person key first");
  const home = kiwiHome();
  const hello = (await daemonHello(home)) ?? (await ensureDaemon());
  if (!hello) throw new Error(`no daemon answers at ${daemonSocketPath(home)}`);
  const label = os.hostname().split(".")[0] || "this computer";
  const named = { pk: who.pk, xpk: who.xpk, name: who.name };
  if (hello.paired && hello.paired.person !== named.pk) await daemonUnpair(home);
  let links: DeviceLink[] | null;
  try {
    links = await listComputer({ pk: hello.machine.pk, xpk: hello.machine.xpk, label });
  } catch (err) {
    if (!store.person) throw err;
    // The person key still certifies this computer when the device list can't be reached or changed.
    links = null;
  }
  if (links) await daemonAdopt(home, { links, person: named });
  else {
    const person = requirePerson();
    await daemonAdopt(home, { cert: await certifyMachine(person, { pk: hello.machine.pk, xpk: hello.machine.xpk, label }), person: named });
  }
  const c: ComputerView = { label, os: process.platform, machinePk: hello.machine.pk, machineXpk: hello.machine.xpk, personPk: who.pk, at: Date.now(), own: true };
  upsertComputer(c);
  return c;
}

async function keepOwnCli(): Promise<KeptCli> {
  const kept = await keepCli(bundledKiwi(), host().app.version(), undefined, undefined, host().app.packaged() ? appBun() : null);
  if (!kept.homebrew) ensureOnPath((line) => noteDaemon(line));
  kiwiBin = !kept.unsure && (!kept.homebrew || compareVersions(kept.version, host().app.version()) >= 0) ? kept : { path: await runnableKiwi(), version: host().app.version() };
  return kept;
}

export async function installCli(): Promise<{ path: string }> {
  return { path: (await keepOwnCli()).path };
}

const say = (line: string): void => {
  logMainLine(line);
  noteDaemon(line);
};

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function startOwnCli(): Promise<void> {
  ownCliPlaced = placeOwnCli();
  return ownCliPlaced;
}

async function placeOwnCli(): Promise<void> {
  try {
    await keepOwnCli();
  } catch (e) {
    // The daemon still runs from the app's own copy, and an older one must give way to it; main.log and the daemon log say why the CLI isn't installed.
    say(`the kiwi CLI wasn't installed at ${cliPath()}: ${reason(e)}`);
    kiwiBin = await runnableKiwi().then(
      (bin) => ({ path: bin, version: host().app.version() }),
      (err: unknown) => {
        say(`the app's own kiwi couldn't be unpacked either, so no daemon starts: ${reason(err)}`);
        return null;
      },
    );
  }
}

export async function keepDaemon(stopped: () => boolean): Promise<void> {
  if (host().app.packaged()) await startOwnCli();
  trimDaemonLog();
  const trimming = setInterval(() => trimDaemonLog(), LOG_TRIM_EVERY_MS);
  await keepOwnTools();
  await ensureDaemon().catch(() => null);
  await keepAlive({
    hello: async (patience) => {
      const probe = await probeDaemon(kiwiHome(), patience === "patient" ? 5_000 : 2_000);
      switch (probe.kind) {
        case "absent":
        case "silent":
          return "silent";
        case "unusable":
          return "unusable";
        case "hello":
          return outdated(probe.hello) ? "outdated" : "answers";
        default: {
          const never: never = probe;
          throw new Error(`unknown hello probe ${JSON.stringify(never)}`);
        }
      }
    },
    holder: () => liveDaemonPid(kiwiHome()),
    start: async () => {
      const before = readDaemonLock(kiwiHome())?.pid ?? null;
      const attempt = await attemptDaemon().catch(() => null);
      return startOutcome({ answered: attempt !== null && attempt.hello !== null, spawned: attempt !== null && attempt.spawned, before, after: readDaemonLock(kiwiHome())?.pid ?? null });
    },
    log: (line) => noteDaemon(line),
    stopped,
    wait: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  clearInterval(trimming);
}
