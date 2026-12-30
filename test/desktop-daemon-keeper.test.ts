import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { liveDaemonPid, readDaemonLock } from "../desktop/src/daemon-client.ts";
import { CHECK_EVERY_MS, keepAlive, retryAfter, startOutcome, type HelloCheck, type Patience, type StartResult } from "../desktop/src/daemon-keeper.ts";

const STARTED: StartResult = { kind: "started" };
const SAME: StartResult = { kind: "same" };
const FAILED: StartResult = { kind: "failed" };

function harness(answers: HelloCheck[], starts: StartResult[], rounds: number, holders: (number | null)[] = [], patient: HelloCheck[] = []) {
  const waits: number[] = [];
  const log: string[] = [];
  let started = 0;
  const d = {
    hello: async (patience: Patience): Promise<HelloCheck> => (patience === "quick" ? (answers.shift() ?? "answers") : (patient.shift() ?? "silent")),
    holder: () => holders.shift() ?? null,
    start: async () => {
      started++;
      return starts.shift() ?? STARTED;
    },
    log: (l: string) => void log.push(l),
    stopped: () => waits.length > rounds,
    wait: async (ms: number) => void waits.push(ms),
  };
  return { d, waits, log, started: () => started };
}

test("a daemon that answers is left alone, checked every 30s", async () => {
  const h = harness(["answers", "answers", "answers"], [], 3);
  await keepAlive(h.d);
  expect(h.started()).toBe(0);
  expect(h.waits.slice(0, 3)).toEqual([CHECK_EVERY_MS, CHECK_EVERY_MS, CHECK_EVERY_MS]);
  expect(h.log).toEqual([]);
});

test("a daemon that stopped answering and holds no lock is started again, and says so", async () => {
  const h = harness(["answers", "silent", "answers"], [STARTED], 3, [null]);
  await keepAlive(h.d);
  expect(h.started()).toBe(1);
  expect(h.log).toEqual(["the daemon wasn't answering; started it again"]);
  expect(h.waits.slice(0, 3)).toEqual([CHECK_EVERY_MS, CHECK_EVERY_MS, CHECK_EVERY_MS]);
});

test("a slow daemon that still holds a live lock is left running: nothing is started and the slow line is logged once across three checks", async () => {
  const h = harness(["silent", "silent", "silent", "answers"], [], 4, [4242, 4242, 4242]);
  await keepAlive(h.d);
  expect(h.started()).toBe(0);
  expect(h.log).toEqual(["the daemon (pid 4242) is slow to answer; leaving it running"]);
  expect(h.waits.slice(0, 4)).toEqual([CHECK_EVERY_MS, CHECK_EVERY_MS, CHECK_EVERY_MS, CHECK_EVERY_MS]);
});

test("a new slow spell, or a new holder, logs the slow line again", async () => {
  const h = harness(["silent", "answers", "silent", "silent"], [], 4, [7, 7, 8]);
  await keepAlive(h.d);
  expect(h.started()).toBe(0);
  expect(h.log).toEqual([
    "the daemon (pid 7) is slow to answer; leaving it running",
    "the daemon (pid 7) is slow to answer; leaving it running",
    "the daemon (pid 8) is slow to answer; leaving it running",
  ]);
});

const UNUSABLE = "the daemon (pid 4242) answers, but not in a way this app can use; starting no second one beside it";

test("a live lock holder that replies with an unusable hello gets no second daemon beside it, and the log says so once", async () => {
  const h = harness(["unusable", "unusable", "unusable"], [], 3, [4242, 4242, 4242]);
  await keepAlive(h.d);
  expect(h.started()).toBe(0);
  expect(h.log).toEqual([UNUSABLE]);
  expect(h.waits.slice(0, 3)).toEqual([CHECK_EVERY_MS, CHECK_EVERY_MS, CHECK_EVERY_MS]);
});

test("a live lock holder that is silent at first and then replies with an unusable hello gets none either, and is never called slow", async () => {
  const h = harness(["silent"], [], 1, [4242], ["unusable"]);
  await keepAlive(h.d);
  expect(h.started()).toBe(0);
  expect(h.log).toEqual([UNUSABLE]);
});

test("one that replies with an unusable hello and holds no lock is followed by a new daemon", async () => {
  const h = harness(["unusable"], [STARTED], 1, [null]);
  await keepAlive(h.d);
  expect(h.started()).toBe(1);
  expect(h.log).toEqual(["the daemon wasn't answering; started it again"]);
});

test("an outdated daemon is replaced even while it holds the lock", async () => {
  const h = harness(["outdated"], [STARTED], 1, [4242]);
  await keepAlive(h.d);
  expect(h.started()).toBe(1);
  expect(h.log).toEqual(["the daemon wasn't answering; started it again"]);
});

test("a start that finds the same daemon answering late logs no restart", async () => {
  const h = harness(["silent", "answers"], [SAME], 2, [null]);
  await keepAlive(h.d);
  expect(h.started()).toBe(1);
  expect(h.log).toEqual([]);
  expect(h.waits.slice(0, 2)).toEqual([CHECK_EVERY_MS, CHECK_EVERY_MS]);
});

test("a start is a new daemon only when one was spawned, something answers and the lock doesn't show the same pid", () => {
  expect(startOutcome({ answered: true, spawned: true, before: 4242, after: 5151 })).toEqual(STARTED);
  expect(startOutcome({ answered: true, spawned: true, before: null, after: 5151 })).toEqual(STARTED);
  expect(startOutcome({ answered: true, spawned: true, before: null, after: null })).toEqual(STARTED);
  expect(startOutcome({ answered: true, spawned: true, before: 4242, after: 4242 })).toEqual(SAME);
  expect(startOutcome({ answered: true, spawned: false, before: null, after: null })).toEqual(SAME);
  expect(startOutcome({ answered: true, spawned: false, before: null, after: 4242 })).toEqual(SAME);
  expect(startOutcome({ answered: true, spawned: false, before: 4242, after: 5151 })).toEqual(SAME);
  expect(startOutcome({ answered: false, spawned: true, before: null, after: 5151 })).toEqual(FAILED);
  expect(startOutcome({ answered: false, spawned: false, before: null, after: null })).toEqual(FAILED);
});

test("a slow daemon that holds the lock and turns out outdated when asked patiently is started over once", async () => {
  const h = harness(["silent", "silent", "silent"], [STARTED], 3, [4242, 4242, 4242], ["silent", "answers", "outdated"]);
  await keepAlive(h.d);
  expect(h.started()).toBe(1);
  expect(h.log).toEqual(["the daemon (pid 4242) is slow to answer; leaving it running", "the daemon wasn't answering; started it again"]);
});

test("a daemon that won't start is retried with a growing wait, capped at 5 minutes, and the wait resets once it's back", async () => {
  const silent: HelloCheck[] = ["silent", "silent", "silent", "silent", "silent", "silent", "silent", "silent", "answers"];
  const h = harness(silent, [FAILED, FAILED, FAILED, FAILED, FAILED, FAILED, FAILED, STARTED], 10);
  await keepAlive(h.d);
  expect(h.waits.slice(0, 10)).toEqual([CHECK_EVERY_MS, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, CHECK_EVERY_MS, CHECK_EVERY_MS]);
  expect(retryAfter(20)).toBe(300_000);
  expect(h.log.at(-1)).toBe("the daemon wasn't answering; started it again");
});

test("nothing is started once the app is quitting", async () => {
  let quitting = false;
  let started = 0;
  await keepAlive({
    hello: async () => "silent",
    holder: () => null,
    start: async () => {
      started++;
      return STARTED;
    },
    log: () => {},
    stopped: () => quitting,
    wait: async () => void (quitting = true),
  });
  expect(started).toBe(0);
});

test("the lock reader names a live holder by the daemon's rule: a running pid beaten within 30s", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kiwi-lock-"));
  try {
    const lock = path.join(home, "daemon.lock");
    expect(readDaemonLock(home)).toBeNull();
    expect(liveDaemonPid(home)).toBeNull();
    fs.writeFileSync(lock, String(process.pid));
    expect(readDaemonLock(home)?.pid).toBe(process.pid);
    expect(liveDaemonPid(home)).toBe(process.pid);
    const old = new Date(Date.now() - 31_000);
    fs.utimesSync(lock, old, old);
    expect(liveDaemonPid(home)).toBeNull();
    fs.writeFileSync(lock, "not a pid");
    expect(readDaemonLock(home)).toBeNull();
    fs.writeFileSync(lock, "2147483646");
    expect(readDaemonLock(home)?.pid).toBe(2147483646);
    expect(liveDaemonPid(home)).toBeNull();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
