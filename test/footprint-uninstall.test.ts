import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { leftAfterUninstall } from "../scripts/footprint.ts";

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
