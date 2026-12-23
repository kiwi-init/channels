import { spawnOwned } from "./owned.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { running } from "../scripts/ci-owned.ts";

const SCRIPTS = join(import.meta.dir, "..", "scripts");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project(tests: Record<string, string>, flows: string[], mac: string[] = [], phone: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-ci-tests-"));
  dirs.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "test"));
  copyFileSync(join(SCRIPTS, "ci-tests.ts"), join(dir, "scripts", "ci-tests.ts"));
  copyFileSync(join(SCRIPTS, "ci-watchdog.ts"), join(dir, "scripts", "ci-watchdog.ts"));
  copyFileSync(join(SCRIPTS, "ci-owned.ts"), join(dir, "scripts", "ci-owned.ts"));
  mkdirSync(join(dir, "src", "daemon"), { recursive: true });
  copyFileSync(join(SCRIPTS, "..", "src", "daemon", "procs.ts"), join(dir, "src", "daemon", "procs.ts"));
  writeFileSync(
    join(dir, "scripts", "ci-flows.ts"),
    `export const FLOWS: string[] = ${JSON.stringify(flows)};\nexport const MAC: string[] = ${JSON.stringify(mac)};\nexport const PHONE: string[] = ${JSON.stringify(phone)};\n`,
  );
  for (const [name, body] of Object.entries(tests)) writeFileSync(join(dir, "test", `${name}.test.ts`), `import { expect, test } from "bun:test";\n${body}\n`);
  return dir;
}

async function run(dir: string, ...args: string[]): Promise<{ code: number; err: string; ms: number }> {
  return runWith({}, dir, ...args);
}

async function runWith(env: Record<string, string>, dir: string, ...args: string[]): Promise<{ code: number; err: string; ms: number }> {
  const started = Date.now();
  const proc = spawnOwned(["bun", "scripts/ci-tests.ts", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { code, err, ms: Date.now() - started };
}

const passing = `test("adds", () => expect(1 + 1).toBe(2));`;

describe("scripts/ci-tests.ts", () => {
  test("all runs every file, unit leaves flows and phone out, flows/mac/phone run only their own lists, and anything else is refused", async () => {
    const dir = project({ a: passing, b: passing, c: passing, d: passing }, ["c"], ["a", "c"], ["d"]);
    expect((await run(dir, "all")).err).toContain("across 4 files.");
    expect((await run(dir, "unit")).err).toContain("across 2 files.");
    expect((await run(dir, "flows")).err).toContain("across 1 file.");
    expect((await run(dir, "mac")).err).toContain("across 2 files.");
    expect((await run(dir, "phone")).err).toContain("across 1 file.");
    expect((await run(dir, "flows-a")).code).toBe(2);
    expect((await run(dir, "all", "--shard=1/2")).code).toBe(2);
  }, 30_000);

  test("KIWI_CI_SHARD runs every nth file of the group, and the tests it runs see neither it nor KIWI_CI_ONLY, so a run they start isn't narrowed again", async () => {
    const sees = `test("sees no narrowing", () => expect([process.env.KIWI_CI_SHARD, process.env.KIWI_CI_ONLY]).toEqual([undefined, undefined]));`;
    const dir = project({ a: sees, b: sees, c: sees, d: sees, e: sees }, []);
    const first = await runWith({ KIWI_CI_SHARD: "1/2" }, dir, "all");
    expect(first.err).toContain("across 3 files.");
    expect(first.code).toBe(0);
    const second = await runWith({ KIWI_CI_SHARD: "2/2" }, dir, "all");
    expect(second.err).toContain("across 2 files.");
    expect(second.code).toBe(0);
    expect((await runWith({ KIWI_CI_SHARD: "1/1", KIWI_CI_ONLY: "test/a.test.ts,test/b.test.ts" }, dir, "all")).err).toContain("across 2 files.");
    expect((await runWith({ KIWI_CI_SHARD: "3/2" }, dir, "all")).code).toBe(2);
  }, 30_000);

  test("a run the watchdog has to kill fails, even when no test failed (T3093, #3189)", async () => {
    const quick = { KIWI_CI_SILENT_MS: "500", KIWI_CI_POLL_MS: "50", GITHUB_ACTIONS: "true" };
    const hangs = `test("waits forever", async () => { await new Promise(() => {}); }, 300_000);`;
    const only = await runWith(quick, project({ hangs }, ["hangs"]), "flows");
    expect(only.err).toContain("watchdog: bun silent 0.5s after all files reported, killed");
    expect(only.err).toContain("bun never finished");
    expect(only.code).toBe(1);
    const after = await runWith(quick, project({ hangs: `${passing}\n${hangs}` }, ["hangs"]), "flows");
    expect(after.err).toContain("bun never finished");
    expect(after.code).toBe(1);
    const teardown = `import { afterAll } from "bun:test";\nafterAll(async () => { await new Promise(() => {}); }, 300_000);\n${passing}`;
    const inAfterAll = await runWith(quick, project({ hangs: teardown }, ["hangs"]), "flows");
    expect(inAfterAll.err).toContain("bun never finished");
    expect(inAfterAll.code).toBe(1);
  }, 90_000);

  test("a test that ends the run with exit 0 fails the group: it didn't run every file", async () => {
    const r = await run(project({ exits: `test("leaves", () => process.exit(0));`, a: passing }, ["exits"]), "flows");
    expect(r.err).toContain("a test ended the run early");
    expect(r.code).toBe(1);
  }, 30_000);

  test("a process a test leaves running with the run's stderr doesn't hold the group after bun test exits", async () => {
    const leaves = `test("leaves a sleeper", async () => {
  const sleeper = Bun.spawn(["sleep", "15"], { stdout: "ignore", stderr: "inherit", detached: true });
  sleeper.unref();
  await Bun.write("sleeper.pid", String(sleeper.pid));
});`;
    const dir = project({ leaves, a: passing }, ["leaves"]);
    const r = await run(dir, "flows");
    expect(running(Number(await Bun.file(join(dir, "sleeper.pid")).text()))).toBe(false);
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(8_000);
  }, 30_000);

  test("the file count comes from the last summary, so a test printing one of its own can't stand in for it", async () => {
    const prints = `test("prints a summary", () => console.error("Ran 9 tests across 9 files."));`;
    const r = await run(project({ prints, a: passing }, ["prints"]), "all");
    expect(r.code).toBe(0);
  }, 30_000);
});
