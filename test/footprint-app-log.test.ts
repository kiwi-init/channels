import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appLogErrors } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-log-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("errors the app wrote to its main.log are counted one per entry, stack lines and other logs aside", () => {
  const home = scratch();
  const logs = path.join(home, ".local", "share", "com.kiwiinit.channels", "stable", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "main.log"), "2026-12-16T03:09:20.379Z Error: invalid buffer size\n      at a (main.js:65:6062)\n      at l (main.js:65:6193)\n");
  fs.writeFileSync(path.join(logs, "main.log.1"), "2026-12-15T01:00:00.000Z TypeError: x is undefined\n");
  fs.writeFileSync(path.join(logs, "other.log"), "2026-12-16T03:09:20.379Z Error: not the app's main log\n");
  const kiwiLogs = path.join(home, ".kiwi", "logs");
  fs.mkdirSync(kiwiLogs, { recursive: true });
  fs.writeFileSync(path.join(kiwiLogs, "main.log"), "2026-12-16T03:09:20.379Z Error: skipped\n");
  expect(appLogErrors(home, [path.join(home, ".kiwi")]).sort()).toEqual(["Error: invalid buffer size", "TypeError: x is undefined"]);
  expect(appLogErrors(scratch())).toEqual([]);
});
