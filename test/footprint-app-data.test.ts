import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appDataBytes, appDataDirs } from "../scripts/footprint-app-data.ts";

const made: string[] = [];

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("the app's data folders are found where each platform keeps them, and only they are counted", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-appdata-"));
  made.push(home);
  const put = (rel: string, bytes: number): void => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), Buffer.alloc(bytes, 1));
  };
  put(".local/share/com.kiwiinit.channels.test/stable/web/GPUCache/data_1", 64 * 1024);
  put("Library/Application Support/com.kiwiinit.channels/stable/kiwi-store-v2.bin", 4096);
  put(".kiwi/versions/1/kiwi", 512 * 1024);
  put("Applications/com.kiwiinit.channels.app/big", 512 * 1024);
  expect(appDataDirs(home).map((d) => path.relative(home, d))).toEqual(["Library/Application Support/com.kiwiinit.channels", ".local/share/com.kiwiinit.channels.test"].sort());
  const bytes = appDataBytes(home);
  expect(bytes).toBeGreaterThanOrEqual(68 * 1024);
  expect(bytes).toBeLessThan(512 * 1024);
});

test("a home without the app has no data folder", () => {
  expect(appDataDirs(path.join(os.tmpdir(), "kiwi-footprint-appdata-missing"))).toEqual([]);
});
