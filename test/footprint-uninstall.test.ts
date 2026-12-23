import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { leftAfterUninstall, uninstallNotes } from "../scripts/footprint.ts";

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
  expect(leftAfterUninstall(scratch())).toEqual({ bytes: 0, folders: [], files: [], unread: [] });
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
