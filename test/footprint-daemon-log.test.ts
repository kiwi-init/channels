import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { daemonLogErrors } from "../scripts/footprint.ts";

const made: string[] = [];
const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-footprint-daemon-log-"));
  made.push(dir);
  return dir;
};

afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("the daemon's error lines count, its start line and the app's notes don't", () => {
  const kiwiHome = scratch();
  fs.writeFileSync(
    path.join(kiwiHome, "daemon.log"),
    ["kiwi daemon 2026.12.7 on /h/.kiwi/daemon.sock (pid 1191)", "kiwi: another kiwi daemon (pid 1191) holds /h/.kiwi/daemon.lock", "2026-12-16T06:09:15.143Z app: replaced an older daemon", ""].join(
      "\n",
    ),
  );
  fs.writeFileSync(path.join(kiwiHome, "daemon.log.1"), "kiwi: a kiwi 2026.12.7 daemon is already running (pid 9813)\n");
  expect(daemonLogErrors(kiwiHome)).toEqual(["kiwi: a kiwi 2026.12.7 daemon is already running (pid 9813)", "kiwi: another kiwi daemon (pid 1191) holds /h/.kiwi/daemon.lock"]);
  expect(daemonLogErrors(scratch())).toEqual([]);
});
