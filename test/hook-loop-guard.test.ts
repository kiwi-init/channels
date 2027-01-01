// A kiwi hook can't start itself again without end: no process pile-up, and no permission prompt held
// for half an hour.
import { spawnOwnedSync } from "./owned.ts";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permissionWaitMs, TERMINAL_WAIT_MS } from "../src/hooks/permission.ts";

setDefaultTimeout(60_000);

const MAIN_TS = join(import.meta.dir, "..", "src", "cli", "main.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const d = mkdtempSync(join(tmpdir(), "kiwi-loop-guard-"));
  dirs.push(d);
  return d;
}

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
