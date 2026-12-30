import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { GRACE_MS, HARNESS_DIR, ledgerLine, ledgersIn, removeTree, RUN_ENV, running, signalSame, stopOwned } from "../scripts/ci-owned.ts";
import { procOf } from "../src/daemon/procs.ts";
import { ledgerSize, pidIn, spawnOwned } from "./owned.ts";

setDefaultTimeout(60_000);

const ROOT = resolve(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "kiwi-owned-"));
const BOUND_MS = GRACE_MS + 1_000 + 2_000;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const STARTED = 8;
const ALIVE = 7;

function reported(report: string): { pid: number; alive: boolean }[] {
  return readFileSync(report, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const e: unknown = JSON.parse(l);
      return typeof e === "object" && e !== null && "pid" in e && Number.isSafeInteger(e.pid) ? { pid: Number(e.pid), alive: "alive" in e && e.alive === true } : { pid: -1, alive: false };
    });
}

const pidsIn = (report: string): number[] => reported(report).map((e) => e.pid);
const aliveIn = (report: string): number => reported(report).filter((e) => e.alive).length;

async function ownedRun(how: "pass" | "fail" | "timeout" | "signal", signal?: "SIGINT" | "SIGTERM") {
  const report = join(dir, `${how}-${signal ?? "none"}.jsonl`);
  const sentinel = spawnOwned(["sleep", "300"]);
  const run = spawnOwned([process.execPath, "test", "./test/fixtures/owned-run.ts"], { cwd: ROOT, env: { ...process.env, OWNED_CASE: how, OWNED_REPORT: report }, stdout: "pipe", stderr: "pipe" });
  if (signal) {
    const end = Date.now() + 30_000;
    while (!existsSync(report) && Date.now() < end) await Bun.sleep(50);
    run.kill(signal);
  }
  const sent = Date.now();
  const code = await Promise.race([run.exited, Bun.sleep(30_000).then(() => null)]);
  const pids = pidsIn(report);
  while (pids.some(running) && Date.now() - sent < BOUND_MS) await Bun.sleep(50);
  const took = Date.now() - sent;
  return { code, took, pids, alive: aliveIn(report), left: pids.filter(running), sentinel };
}

test("an owned run cleans up everything it started, whether the test passes, fails or times out: a child, one that ignores TERM, one that execs, a child's own child, an orphaned detached grandchild and a detached daemon", async () => {
  for (const how of ["pass", "fail", "timeout"] as const) {
    const r = await ownedRun(how);
    expect({ how, exited: r.code !== null }).toEqual({ how, exited: true });
    expect(r.code === 0).toBe(how === "pass");
    expect({ how, started: r.pids.length, alive: r.alive }).toEqual({ how, started: STARTED, alive: ALIVE });
    expect({ how, left: r.left }).toEqual({ how, left: [] });
    expect({ how, sentinel: running(r.sentinel.pid) }).toEqual({ how, sentinel: true });
    r.sentinel.kill();
  }
});

test("an owned run stopped by SIGINT or SIGTERM cleans up the same, within the TERM grace and the kill that follows it", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const r = await ownedRun("signal", signal);
    expect({ signal, exited: r.code !== null }).toEqual({ signal, exited: true });
    expect(r.took).toBeLessThan(BOUND_MS);
    expect({ signal, started: r.pids.length, alive: r.alive }).toEqual({ signal, started: STARTED, alive: ALIVE });
    expect({ signal, left: r.left }).toEqual({ signal, left: [] });
    expect({ signal, sentinel: running(r.sentinel.pid) }).toEqual({ signal, sentinel: true });
    r.sentinel.kill();
  }
});

test("a parallel run under scripts/ci-tests.ts stopped by SIGINT or SIGTERM leaves nothing its workers started, and removes its own temp root", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const report = join(dir, `runner-${signal}.jsonl`);
    const sentinel = spawnOwned(["sleep", "300"]);
    const own = join(dir, `tmp-${signal}`);
    mkdirSync(own);
    const runner = spawnOwned([process.execPath, "scripts/ci-tests.ts", "all"], {
      cwd: ROOT,
      env: { ...process.env, TMPDIR: own, KIWI_CI_ONLY: "./test/fixtures/owned-run.ts", OWNED_CASE: "signal", OWNED_REPORT: report },
      stdout: "pipe",
      stderr: "pipe",
    });
    const end = Date.now() + 30_000;
    while (!existsSync(report) && Date.now() < end) await Bun.sleep(50);
    await Bun.sleep(300);
    const roots = [...new Bun.Glob("kiwi-tmp-*").scanSync({ cwd: own, onlyFiles: false })];
    expect(roots.length).toBeGreaterThan(0);
    runner.kill(signal);
    const sent = Date.now();
    const code = await Promise.race([runner.exited, Bun.sleep(30_000).then(() => null)]);
    const pids = pidsIn(report);
    while (pids.some(running) && Date.now() - sent < BOUND_MS + GRACE_MS) await Bun.sleep(50);
    expect({ signal, exited: code !== null }).toEqual({ signal, exited: true });
    expect(Date.now() - sent).toBeLessThan(BOUND_MS + GRACE_MS);
    expect({ signal, started: pids.length, alive: aliveIn(report) }).toEqual({ signal, started: STARTED, alive: ALIVE });
    expect({ signal, left: pids.filter(running) }).toEqual({ signal, left: [] });
    expect({ signal, roots: roots.filter((r) => existsSync(join(own, r))) }).toEqual({ signal, roots: [] });
    expect({ signal, sentinel: running(sentinel.pid) }).toEqual({ signal, sentinel: true });
    sentinel.kill();
  }
});

test("a test that ignores the stop is stopped before the temp root goes, so nothing makes it again, and a process outside the run that has its environment lives on: run by bun itself or by a worker, after SIGINT, after SIGTERM, and when bun is killed", async () => {
  const late = "./test/fixtures/owned-late.ts";
  const two = `${late},./test/ci-watchdog.test.ts`;
  const cases = [
    { files: late, how: "SIGINT" },
    { files: late, how: "SIGTERM" },
    { files: two, how: "SIGINT" },
    { files: two, how: "SIGTERM" },
    { files: two, how: "bun killed" },
  ] as const;
  const results = await Promise.all(
    cases.map(async ({ files, how }, i) => {
      const report = join(dir, `late-${i}.json`);
      const own = join(dir, `late-tmp-${i}`);
      mkdirSync(own);
      const runner = spawnOwned([process.execPath, "scripts/ci-tests.ts", "all"], {
        cwd: ROOT,
        env: { ...process.env, TMPDIR: own, KIWI_CI_ONLY: files, OWNED_REPORT: report },
        stdout: "ignore",
        stderr: "ignore",
      });
      const worker = await pidIn(report, 30_000, "worker");
      const { run } = JSON.parse(readFileSync(report, "utf8"));
      const stranger = spawnOwned(["sleep", "300"], { env: { ...process.env, [RUN_ENV]: run } });
      if (how === "bun killed") process.kill(await pidIn(report, 1_000, "coordinator"), "SIGKILL");
      else runner.kill(how);
      const code = await Promise.race([runner.exited, Bun.sleep(20_000).then(() => null)]);
      await Bun.sleep(500);
      return { files, how, exited: code !== null, alive: running(worker), stranger: running(stranger.pid), left: readdirSync(own) };
    }),
  );
  expect(results).toEqual(cases.map((c) => ({ ...c, exited: true, alive: false, stranger: true, left: [] })));
});

test("a stop signals a process only while it is still the one that was recorded: a process id taken over by another is left alone", async () => {
  const p = spawnOwned(["sleep", "300"]);
  const { pid, start } = procOf(p.pid) ?? { pid: 0, start: "" };
  expect(pid).toBe(p.pid);
  signalSame({ pid, start: `${start}0` }, "SIGKILL");
  await Bun.sleep(200);
  expect(running(pid)).toBe(true);
  signalSame({ pid, start }, "SIGKILL");
  expect(await p.exited).not.toBe(0);
  expect(running(pid)).toBe(false);
});

test("a run reads only the ledgers in its own folders: through a link to its temp root, but never through a linked folder or a linked ledger", async () => {
  const real = join(dir, "ledgers");
  const link = `${real}.link`;
  const other = join(dir, "other-run");
  for (const d of [join(real, `${HARNESS_DIR}own`), join(real, `${HARNESS_DIR}none`), join(real, `${HARNESS_DIR}file-link`), other]) mkdirSync(d, { recursive: true });
  symlinkSync(real, link);
  const [mine, stranger] = [spawnOwned(["sleep", "300"]), spawnOwned(["sleep", "300"])];
  writeFileSync(join(real, `${HARNESS_DIR}own`, "spawns.jsonl"), ledgerLine(mine.pid, false, ["sleep"]));
  writeFileSync(join(other, "spawns.jsonl"), ledgerLine(stranger.pid, false, ["sleep"]));
  symlinkSync(other, join(real, `${HARNESS_DIR}dir-link`));
  symlinkSync(join(other, "spawns.jsonl"), join(real, `${HARNESS_DIR}file-link`, "spawns.jsonl"));
  const found = ledgersIn(link);
  expect(found).toEqual([join(link, `${HARNESS_DIR}own`, "spawns.jsonl")]);
  for (const ledger of found) await stopOwned(ledger, 0, { sweep: true });
  expect({ mine: running(mine.pid), stranger: running(stranger.pid) }).toEqual({ mine: false, stranger: true });
});

test("removing a run's temp root goes on until it is gone, and says so when it can't: a removal that meets another one can return early without an error", () => {
  const root = join(dir, "half-removed");
  mkdirSync(join(root, "kept"), { recursive: true });
  let calls = 0;
  removeTree(root, (d) => {
    if (++calls === 2) rmSync(d, { recursive: true, force: true });
  });
  expect({ calls, left: existsSync(root) }).toEqual({ calls: 2, left: false });
  mkdirSync(root);
  expect(() => removeTree(root, () => {})).toThrow("is still there");
});

const fields = (node: unknown): Record<string, unknown> => (node && typeof node === "object" && !Array.isArray(node) ? Object.fromEntries(Object.entries(node)) : {});

const rawSpawns = (file: string): number => {
  let found = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    const n = fields(node);
    const callee = fields(n.callee);
    const object = fields(callee.object);
    const property = fields(callee.property);
    if (n.type === "CallExpression" && callee.type === "MemberExpression" && object.type === "Identifier" && object.name === "Bun" && (property.name === "spawn" || property.name === "spawnSync"))
      found++;
    for (const v of Object.values(n)) if (v && typeof v === "object") walk(v);
  };
  walk(parseSync(file, readFileSync(join(ROOT, file), "utf8")).program);
  return found;
};

test("stopping one test's processes reaches a child that exec'd and a child's own child, by their start time and group, and leaves an identical process started before it alone", async () => {
  const sentinel = spawnOwned(["sleep", "300"]);
  const from = ledgerSize();
  const kidFile = join(dir, "in-process-child");
  const execd = spawnOwned(["sh", "-c", "exec sleep 300"]);
  const parent = spawnOwned(
    [
      process.execPath,
      "-e",
      `const c = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] }); require("node:fs").writeFileSync(process.env.KID_FILE, String(c.pid)); setInterval(() => {}, 60_000);`,
    ],
    { env: { ...process.env, KID_FILE: kidFile } },
  );
  const kid = (): number => (existsSync(kidFile) ? Number(readFileSync(kidFile, "utf8")) : 0);
  const end = Date.now() + 10_000;
  while (!(kid() > 0) && Date.now() < end) await Bun.sleep(20);
  const child = kid();
  expect(child).toBeGreaterThan(0);
  await Bun.sleep(200);
  expect([execd.pid, parent.pid, child].map(running)).toEqual([true, true, true]);
  const started = Date.now();
  await stopOwned(undefined, from);
  expect(Date.now() - started).toBeLessThan(BOUND_MS);
  expect({ execd: running(execd.pid), parent: running(parent.pid), child: running(child) }).toEqual({ execd: false, parent: false, child: false });
  expect(running(sentinel.pid)).toBe(true);
});

test("test files start processes only through the owned helpers, so every child is in a ledger; script text they write is left alone", () => {
  const files = [...new Bun.Glob("test/**/*.ts").scanSync({ cwd: ROOT })].filter((f) => f !== "test/owned.ts" && !f.startsWith("test/fixtures/"));
  expect(files.length).toBeGreaterThan(50);
  expect(files.filter((f) => rawSpawns(f) > 0)).toEqual([]);
  expect(rawSpawns("test/fixtures/place-quit.ts")).toBe(1);
});
