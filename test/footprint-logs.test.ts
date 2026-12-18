import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { logFiles } from "../scripts/footprint-logs.ts";

const made: string[] = [];

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("logs and their rotated copies are counted wherever they sit, biggest first, other files and skipped folders not", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-logs-"));
  made.push(home);
  const put = (rel: string, bytes: number): void => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), "x".repeat(bytes));
  };
  put(".kiwi/daemon.log", 10);
  put(".kiwi/daemon.log.1", 300);
  put(".kiwi/agents/logs/clever-fox.log", 40);
  put(".local/share/app/logs/main.log", 20);
  put(".kiwi/cache/room.jsonl", 5000);
  put(".kiwi/catalog", 5000);
  put("Applications/Channels/resources/build.log", 9000);
  const found = logFiles(home, [path.join(home, "Applications")]);
  expect(found.map((f) => [path.relative(home, f.path), f.bytes])).toEqual([
    [".kiwi/daemon.log.1", 300],
    [".kiwi/agents/logs/clever-fox.log", 40],
    [".local/share/app/logs/main.log", 20],
    [".kiwi/daemon.log", 10],
  ]);
});

test("a home that doesn't exist has no logs", () => {
  expect(logFiles(path.join(os.tmpdir(), "kiwi-footprint-logs-missing"))).toEqual([]);
});
