import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freezeInstall, halfMade, Launch, outlived, probing, processes, whyNot, type Launched, type Look } from "../desktop/scripts/eb-install-moment.ts";
import { spawnOwned } from "./owned.ts";

const dir = mkdtempSync(join(tmpdir(), "kiwi-install-moment-"));
setDefaultTimeout(60_000);
const path = process.env.PATH;
const launches: Launch[] = [];
afterEach(() => {
  process.env.PATH = path;
  for (const launch of launches.splice(0)) launch.end();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bundle = join(dir, "kiwi.js");
writeFileSync(bundle, 'if (process.argv.includes("--version")) Bun.sleepSync(3_000);\nconsole.log("1.2.3");\n');

interface App {
  home: string;
  app: Launched;
  launch: Launch;
  exited: Promise<number>;
}

function open(name: string, ...args: string[]): App {
  const home = join(dir, name);
  mkdirSync(home);
  const run = spawnOwned([process.execPath, join(import.meta.dir, "fixtures", "install-quit.ts"), ...args], {
    env: { ...process.env, KIWI_INSTALL: "", HOME: home },
    stdout: "ignore",
    stderr: "ignore",
  });
  const app = { root: run.pid, mark: home, ended: () => run.exitCode !== null || run.signalCode !== null };
  const launch = new Launch(app);
  launches.push(launch);
  return { home, app, launch, exited: run.exited };
}

function fakePs(body: string): void {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "ps"), 0o755);
  process.env.PATH = `${bin}:${path}`;
}

async function freeze({ app, launch, home }: App): Promise<Extract<Look, { kind: "frozen" }>> {
  const look = await freezeInstall(app, launch, home, 20_000, true);
  if (look.kind !== "frozen") throw new Error(whyNot(look, home));
  return look;
}

async function quitMidInstall(a: App): Promise<{ left: number; files: number }> {
  const { probe } = await freeze(a);
  expect(halfMade(a.home)).toHaveLength(1);
  expect(a.launch.look().map((p) => ({ stopped: p.stat.startsWith("T"), probe: probing(p) }))).toEqual([
    { stopped: true, probe: false },
    { stopped: true, probe: true },
  ]);
  a.launch.quit(probing);
  expect(await a.exited).toBe(0);
  return { left: outlived(a.launch, probe, () => false).length, files: halfMade(a.home).length };
}

test("the app and its launcher's first answer are frozen, and a clean quit leaves nothing", async () => {
  expect(await quitMidInstall(open("clean", bundle))).toEqual({ left: 0, files: 0 });
});

test("an app that quits without ending its install is caught: the launcher outlives it and the half-made file stays", async () => {
  expect(await quitMidInstall(open("careless", bundle, "carelessly"))).toEqual({ left: 1, files: 1 });
});

test("an app that removes the file but leaves the launcher running is caught", async () => {
  expect(await quitMidInstall(open("files-only", bundle, "files only"))).toEqual({ left: 1, files: 0 });
});

test("a ps that fails is an error, not an app that is gone, and the frozen app and launcher still end", async () => {
  const a = open("no-ps", bundle);
  await freeze(a);
  const pids = a.launch.look().map((p) => p.pid);
  fakePs("exit 1");
  expect(() => a.launch.look()).toThrow("ps didn't list the processes (exit 1)");
  expect(() => a.launch.quit(probing)).toThrow("ps didn't list");
  expect(() => a.launch.end()).toThrow("ps didn't list");
  process.env.PATH = path;
  await a.exited;
  expect(pids).toHaveLength(2);
  expect(a.launch.look()).toEqual([]);
});

const listed = (pid: number, pgid: number, second: number) => `echo '${pid} 1 ${pgid} Mon Dec 28 12:00:0${second} 2026 S something'; echo '${process.pid} 1 1 Mon Dec 28 11:00:00 2026 S check'`;

test("a pid that a later process uses again is not this launch's", () => {
  let ended = false;
  const launch = new Launch({ root: 8765, mark: "no command has this", ended: () => ended });
  fakePs(listed(8765, 8765, 0));
  expect(launch.look().map((p) => p.pid)).toEqual([8765]);
  ended = true;
  fakePs(listed(8765, 2222, 0));
  expect(launch.look().map((p) => p.pid)).toEqual([8765]);
  fakePs(listed(8765, 2222, 3));
  expect(launch.look()).toEqual([]);
});

test("an app that ends as it is let go for a moment is not stopped again", async () => {
  const { app } = open("ends-meanwhile");
  let ended = false;
  const launch = new Launch({ ...app, ended: () => ended });
  const thaw = launch.thaw.bind(launch);
  launch.thaw = () => {
    thaw();
    ended = true;
  };
  fakePs(listed(app.root, app.root, 0));
  expect(await launch.freeze()).toBeNull();
  process.env.PATH = path;
  expect(ended).toBe(true);
  expect(processes().find((p) => p.pid === app.root)?.stat).not.toStartWith("T");
});

test("an empty group is an app that ended, before anything else says so", async () => {
  const { app, home } = open("empty-group");
  const version = join(home, ".kiwi", "versions", "1.2.3");
  mkdirSync(version, { recursive: true });
  writeFileSync(join(version, "kiwi.new-42-abc"), "");
  const unsaid = { ...app, ended: () => false };
  fakePs(`echo '${process.pid} 1 1 Mon Dec 28 11:00:00 2026 S check'`);
  expect((await freezeInstall(unsaid, new Launch(unsaid), home, 2_000, true)).kind).toBe("ended");
});

test("another launch of the same app is not this one's", async () => {
  const mine = open("mine");
  const other = open("other");
  expect(mine.launch.look().map((p) => p.pid)).toEqual([mine.app.root]);
  mine.launch.end();
  await mine.exited;
  expect(processes().some((p) => p.pid === other.app.root)).toBe(true);
});

test("an install nobody saw, one that never came and an app that ended are told apart, each with the end of main.log", async () => {
  const idle = open("idle");
  const why = async (a: App, ms: number) => {
    const look = await freezeInstall(a.app, a.launch, a.home, ms, true);
    return look.kind === "frozen" ? "frozen" : whyNot(look, a.home);
  };
  expect(await why(idle, 300)).toMatch(/^no CLI was in place after 0\.\ds.*\(the app wrote none\)$/s);
  mkdirSync(join(idle.home, ".kiwi", "bin"), { recursive: true });
  writeFileSync(join(idle.home, ".kiwi", "bin", "kiwi"), "");
  writeFileSync(join(idle.home, "main.log"), "first\nlast\n");
  expect(await why(idle, 5_000)).toMatch(/^the CLI was in place after .*\nfirst\nlast$/s);
  expect(await why(open("gone", bundle, "at once"), 20_000)).toStartWith("the app ended by itself after");
});

test("every unfinished file of an install counts as half-made, also a link to nothing", () => {
  const home = join(dir, "unfinished");
  const version = join(home, ".kiwi", "versions", "1.2.3");
  mkdirSync(version, { recursive: true });
  mkdirSync(join(home, ".kiwi", "bin"));
  writeFileSync(join(version, "new-42-abc-kiwi"), "");
  writeFileSync(join(version, "news.txt"), "");
  symlinkSync("nowhere", join(home, ".kiwi", "bin", "kiwi.link-42-abc"));
  expect(halfMade(home).sort()).toEqual([".kiwi/bin/kiwi.link-42-abc (0 MB)", ".kiwi/versions/1.2.3/new-42-abc-kiwi (0 MB)"]);
});

test("a folder that can't be read is an error, not an empty one", () => {
  const home = join(dir, "not-a-folder");
  writeFileSync(home, "");
  expect(() => halfMade(home)).toThrow("ENOTDIR");
});
