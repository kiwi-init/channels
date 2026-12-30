// A kiwi hook, or the launcher that starts kiwi, can't start itself again without end: no process
// pile-up from a shim that resolves back to itself, and no permission prompt held for half an hour.
import { spawnOwnedSync } from "./owned.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepCli, launcherScript } from "../desktop/src/cli.ts";
import { permissionWaitMs, TERMINAL_WAIT_MS } from "../src/hooks/permission.ts";

setDefaultTimeout(60_000);

const MAIN_TS = join(import.meta.dir, "..", "src", "cli", "main.ts");
const dirs: string[] = [];
const before = process.env["KIWI_INSTALL"];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (before === undefined) delete process.env["KIWI_INSTALL"];
  else process.env["KIWI_INSTALL"] = before;
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "kiwi-loop-guard-"));
  dirs.push(d);
  return d;
}

test.skipIf(process.platform === "win32")("a launcher whose Bun is the launcher itself stops at once and says so, instead of starting itself forever", () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'console.log("kiwi ran");\n');
  const self = join(dir, "kiwi");
  writeFileSync(self, launcherScript(self, bundle, self), { mode: 0o755 });
  const run = spawnSync(self, ["hook", "listen"], { encoding: "utf8", timeout: 10_000 });
  expect(run.status).toBe(126);
  expect(run.stderr).toContain("would start itself again");
});

test.skipIf(process.platform === "win32")("a launcher started straight from another launcher, with no kiwi in between, stops at once", () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'console.log("kiwi ran");\n');
  const self = join(dir, "kiwi");
  writeFileSync(self, launcherScript(process.execPath, bundle, self), { mode: 0o755 });
  expect(spawnSync(self, [], { encoding: "utf8", timeout: 10_000 }).stdout.trim()).toBe("kiwi ran");
  const nested = spawnSync(self, [], { encoding: "utf8", timeout: 10_000, env: { ...process.env, KIWI_LAUNCHER: join(dir, "other") } });
  expect(nested.status).toBe(126);
  expect(nested.stdout).toBe("");
});

test.skipIf(process.platform === "win32")("the app never writes a launcher whose Bun is the launcher's own path", async () => {
  const dir = folder();
  const bundle = join(dir, "kiwi.js");
  writeFileSync(bundle, 'if (process.argv.includes("--version")) console.log("kiwi 9.9.9");\n');
  process.env["KIWI_INSTALL"] = join(dir, "bin");
  mkdirSync(join(dir, "bin"));
  await expect(keepCli(bundle, "9.9.9", [], undefined, join(dir, "bin", "kiwi"))).rejects.toThrow("would start itself");
});

test("a kiwi hook started from inside another kiwi hook does nothing and ends at once", () => {
  const home = folder();
  const t0 = Date.now();
  const r = spawnOwnedSync([process.execPath, MAIN_TS, "hook", "prompt"], {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_IN_HOOK: "1", CLAUDECODE: "1" },
    stdin: new Blob(['{"session_id":"s"}']),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  expect(r.stdout.toString()).toBe("");
  expect(r.stderr.toString()).toBe("");
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(readdirSync(home)).toEqual([]);
});

test("a permission prompt in a person's own terminal waits a minute for the app; a session kiwi or an SDK host runs keeps the long wait", () => {
  expect(permissionWaitMs({})).toBe(TERMINAL_WAIT_MS);
  expect(permissionWaitMs({ CLAUDE_CODE_ENTRYPOINT: "cli" })).toBe(TERMINAL_WAIT_MS);
  expect(permissionWaitMs({ CLAUDE_CODE_ENTRYPOINT: "cli", KIWI_LOOP: "1" })).toBeGreaterThan(TERMINAL_WAIT_MS);
  expect(permissionWaitMs({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" })).toBeGreaterThan(TERMINAL_WAIT_MS);
});
