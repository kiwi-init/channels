import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { biggestLeft, filesLeft, leftAfterUninstall } from "../scripts/footprint.ts";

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
  expect(left.map((r) => path.relative(home, r.path).split(path.sep).join("/"))).toEqual(["AppData/Local/channels-updater", "AppData/Roaming/Channels"]);
  expect(left[0]!.bytes).toBeGreaterThanOrEqual(64 * 1024);
  expect(leftAfterUninstall(scratch())).toEqual([]);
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
  const files = filesLeft(folder);
  expect(files.map((f) => path.basename(f.path))).toEqual(["big.db", "middle.dat", "small.log"]);
  const said = biggestLeft(home, files, 1);
  expect(said).toHaveLength(2);
  expect(said[0]).toContain(`\`${path.join("~", "AppData", "Local", "Microsoft", "Windows", "Caches", "big.db")}\``);
  expect(said[0]).toMatch(/ \d{4} KB in .*, written 1970-01-01T00:16:40\.000Z\.$/);
  expect(said[1]).toContain("in 2 smaller files, all named in footprint.json");
  expect(biggestLeft(home, files)).toHaveLength(3);
  expect(filesLeft(path.join(home, "nothing"))).toEqual([]);
});
