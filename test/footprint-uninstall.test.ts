import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { leftAfterUninstall, shortcutsLeft, startUninstaller, uninstall, uninstallNotes } from "../scripts/footprint.ts";

const MB = 1024 * 1024;
const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-uninstall-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("what an uninstall leaves in AppData counts, the app's own data folder, temp files and empty folders don't", () => {
  const home = scratch();
  const put = (file: string, bytes: number): void => {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), Buffer.alloc(bytes, 1));
  };
  put("AppData/Local/channels-updater/installer.exe", 64 * 1024);
  put("AppData/Roaming/Channels/Preferences", 8 * 1024);
  put("AppData/Local/com.kiwiinit.channels.test/stable/kiwi-store-v2.bin", 8 * 1024);
  put("AppData/Local/Temp/nsis-scratch.tmp", 8 * 1024);
  fs.mkdirSync(path.join(home, "AppData/Local/Programs"), { recursive: true });
  const left = leftAfterUninstall(home);
  expect(left.folders.map((r) => path.relative(home, r.path).split(path.sep).join("/"))).toEqual(["AppData/Local/channels-updater", "AppData/Roaming/Channels"]);
  expect(left.folders[0]!.bytes).toBeGreaterThanOrEqual(64 * 1024);
  expect(leftAfterUninstall(scratch())).toEqual({ bytes: 0, folders: [], files: [], notOurs: [], unread: [] });
});

test("the biggest files an uninstall leaves are named with their size, the smaller ones counted", () => {
  const home = scratch();
  const folder = path.join(home, "AppData", "Local", "Microsoft");
  const put = (file: string, kb: number): void => {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), Buffer.alloc(kb * 1024, 1));
    fs.utimesSync(path.join(folder, file), 1_000, 1_000);
  };
  put("small.log", 8);
  put(path.join("Windows", "Caches", "big.db"), 1024);
  put(path.join("Windows", "middle.dat"), 64);
  const outside = path.join(home, "outside.bin");
  fs.writeFileSync(outside, Buffer.alloc(2 * MB, 1));
  fs.symlinkSync(home, path.join(folder, "loop"), "junction");
  const left = leftAfterUninstall(home);
  expect(left.files.slice(0, 3).map((f) => path.basename(f.path))).toEqual(["big.db", "middle.dat", "small.log"]);
  expect(left.files.some((f) => f.path.endsWith("outside.bin"))).toBe(false);
  const sum = left.files.reduce((n, f) => n + f.bytes, 0);
  expect(left.bytes).toBe(sum);
  expect(left.folders).toEqual([{ path: folder, bytes: sum }]);
  const said = uninstallNotes(home, left, 1);
  expect(said).toHaveLength(3);
  expect(said[1]).toContain(`\`${path.join("~", "AppData", "Local", "Microsoft", "Windows", "Caches", "big.db")}\``);
  expect(said[1]).toMatch(/ \d{4} KB in .*, written 1970-01-01T00:16:40\.000Z\.$/);
  expect(said[2]).toContain("smaller files, all named in footprint.json");
});

test("PowerShell's module cache is named but not counted, and nothing beside it is left out", () => {
  const home = scratch();
  const folder = path.join(home, "AppData", "Local", "Microsoft", "Windows", "PowerShell");
  fs.mkdirSync(folder, { recursive: true });
  for (const name of ["ModuleAnalysisCache", "ModuleAnalysisCache2", "other.dat"]) fs.writeFileSync(path.join(folder, name), Buffer.alloc(1520 * 1024, 1));
  const left = leftAfterUninstall(home);
  expect(left.files.map((f) => path.basename(f.path)).sort()).toEqual(["ModuleAnalysisCache2", "other.dat"]);
  expect(left.notOurs.map((f) => f.path)).toEqual([path.join(folder, "ModuleAnalysisCache")]);
  expect(left.bytes).toBe(left.files.reduce((n, f) => n + f.bytes, 0));
  expect(left.folders.map((f) => f.bytes)).toEqual([left.bytes]);
  const named = uninstallNotes(home, left).filter((n) => n.includes(`ModuleAnalysisCache\``));
  expect(named).toHaveLength(1);
  expect(named[0]).toMatch(/not counted, .* \d{4} KB in /);
});

test("PowerShell's module cache is known on Windows however its path is written, and a file beside it still counts", () => {
  const home = scratch();
  const folder = path.join(home, "AppData", "Local", "Microsoft", "WINDOWS", "powershell");
  fs.mkdirSync(folder, { recursive: true });
  for (const name of ["moduleanalysiscache", "moduleanalysiscache.bak"]) fs.writeFileSync(path.join(folder, name), Buffer.alloc(8 * 1024, 1));
  const counted = (platform: NodeJS.Platform): string[] =>
    leftAfterUninstall(home, platform)
      .files.map((f) => path.basename(f.path))
      .sort();
  expect(counted("win32")).toEqual(["moduleanalysiscache.bak"]);
  expect(counted("linux")).toEqual(["moduleanalysiscache", "moduleanalysiscache.bak"]);
});

function installed(): { home: string; uninstaller: string; inMenu: string; onDesktop: string } {
  const home = scratch();
  const uninstaller = path.join(home, "Uninstall Channels.exe");
  const menu = path.join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs");
  const inMenu = path.join(menu, "Channels.lnk");
  const onDesktop = path.join(home, "Desktop", "Channels.lnk");
  fs.mkdirSync(menu, { recursive: true });
  fs.mkdirSync(path.dirname(onDesktop));
  for (const f of [uninstaller, inMenu, onDesktop, path.join(menu, "Other.lnk")]) fs.writeFileSync(f, "x");
  return { home, uninstaller, inMenu, onDesktop };
}

test("an uninstall has ended once the shortcuts are gone too, also when their folder goes", async () => {
  const { home, uninstaller, inMenu, onDesktop } = installed();
  const ends = uninstall(home, uninstaller, () => null, 10_000, 10);
  fs.rmSync(uninstaller);
  await Bun.sleep(50);
  fs.rmSync(inMenu);
  await Bun.sleep(50);
  fs.rmSync(path.dirname(onDesktop), { recursive: true });
  expect(await ends).toEqual({ failed: null, shortcuts: [] });
  expect(shortcutsLeft(scratch())).toEqual([]);
});

test("a shortcut that stays is counted, and an uninstaller that stays, is missing or can't start fails", async () => {
  const { home, uninstaller, inMenu, onDesktop } = installed();
  const both = [onDesktop, inMenu];
  expect(await uninstall(home, uninstaller, () => null, 50, 10)).toEqual({ failed: `${uninstaller} was still there after 0.05 s`, shortcuts: both });
  expect(await uninstall(home, uninstaller, () => "it exited 2", 10_000, 10)).toEqual({ failed: "it exited 2", shortcuts: both });
  const removes = (): null => {
    fs.rmSync(uninstaller);
    return null;
  };
  expect(await uninstall(home, uninstaller, removes, 50, 10)).toEqual({ failed: null, shortcuts: both });
  expect(await uninstall(home, uninstaller, () => null, 10_000, 10)).toEqual({ failed: `there is no ${uninstaller}`, shortcuts: both });
});

test("a shortcut that goes only after the limit still counts, however long the pause between two looks", async () => {
  const { home, uninstaller, inMenu, onDesktop } = installed();
  fs.rmSync(onDesktop);
  const given: number[] = [];
  const late = Bun.sleep(250).then(() => fs.rmSync(inMenu));
  const ended = await uninstall(
    home,
    uninstaller,
    (within) => {
      given.push(within);
      fs.rmSync(uninstaller);
      return null;
    },
    50,
    500,
  );
  expect(ended).toEqual({ failed: null, shortcuts: [inMenu] });
  expect(given[0]).toBeLessThanOrEqual(50);
  await late;
  expect(await uninstall(home, inMenu, () => null, 0, 10)).toEqual({ failed: `there is no ${inMenu}`, shortcuts: [] });
  fs.writeFileSync(uninstaller, "x");
  expect((await uninstall(home, uninstaller, () => null, 0, 10)).failed).toBe("there was no time left to start it");
});

test.skipIf(process.platform === "win32")("the uninstaller's own failure is told apart: it can't run, it exits badly, it takes too long", () => {
  const dir = scratch();
  const script = (name: string, body: string): string => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  const env = { PATH: process.env["PATH"] };
  expect(startUninstaller(script("fine", '[ "$1" = /S ]'), env, 5_000)).toBeNull();
  expect(startUninstaller(script("bad", "exit 3"), env, 5_000)).toBe("it exited 3");
  expect(startUninstaller(path.join(dir, "missing"), env, 5_000)).toBe("it couldn't be run (ENOENT)");
  expect(startUninstaller(script("slow", "exec sleep 20"), env, 100)).toBe("it couldn't be run (ETIMEDOUT)");
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a shortcut folder that can't be read fails the uninstall instead of looking empty", async () => {
  const { home, uninstaller, inMenu } = installed();
  const menu = path.dirname(inMenu);
  fs.chmodSync(menu, 0o000);
  const removes = (): null => {
    fs.rmSync(uninstaller);
    return null;
  };
  const ended = await uninstall(home, uninstaller, removes, 50, 10);
  fs.chmodSync(menu, 0o700);
  expect(ended).toEqual({ failed: "couldn't look for what is left (EACCES)", shortcuts: null });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("what can't be read after an uninstall is named, and the rest still counts", () => {
  const home = scratch();
  const local = path.join(home, "AppData", "Local");
  const put = (file: string): void => {
    fs.mkdirSync(path.dirname(path.join(local, file)), { recursive: true });
    fs.writeFileSync(path.join(local, file), Buffer.alloc(8 * 1024, 1));
  };
  put("open/seen.dat");
  put("shut/hidden.dat");
  put("listed/locked.dat");
  fs.chmodSync(path.join(local, "shut"), 0o000);
  fs.chmodSync(path.join(local, "listed"), 0o600);
  const left = leftAfterUninstall(home);
  fs.chmodSync(path.join(local, "shut"), 0o700);
  fs.chmodSync(path.join(local, "listed"), 0o700);
  expect(left.files.map((f) => path.basename(f.path))).toEqual(["seen.dat"]);
  expect(left.unread.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
    { path: path.join(local, "listed", "locked.dat"), why: "EACCES" },
    { path: path.join(local, "shut"), why: "EACCES" },
  ]);
  const said = uninstallNotes(home, left).filter((n) => n.includes("couldn't be read (EACCES)"));
  expect(said).toHaveLength(2);
});
