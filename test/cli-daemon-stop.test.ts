import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonHello, daemonSock, startDaemon, type Daemon } from "../src/daemon.ts";
import { VERSION } from "../src/version.ts";
import { spawnOwned } from "./owned.ts";

setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const home = mkdtempSync(join(tmpdir(), "kiwi-cli-daemon-stop-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let daemon: Daemon | undefined;
beforeAll(async () => {
  daemon = await startDaemon();
});
afterAll(async () => {
  await daemon?.stop().catch(() => {});
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

async function kiwi(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = spawnOwned([process.execPath, MAIN, ...args], { cwd: home, env: { ...process.env, KIWI_HOME: home }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test("kiwi daemon with a word it doesn't know refuses, and starts no daemon of its own", async () => {
  const r = await kiwi("daemon", "frobnicate");
  expect(r.code).toBe(2);
  expect(r.err).toContain('kiwi daemon takes no "frobnicate"');
  expect((await daemonHello()).pid).toBe(process.pid);
});

test("kiwi daemon stop stops the running daemon and says which, and says so when none runs", async () => {
  const r = await kiwi("daemon", "stop");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`stopped the kiwi ${VERSION} daemon (pid ${process.pid})`);
  expect(await daemonHello().catch(() => null)).toBeNull();
  if (process.platform !== "win32") expect(existsSync(daemonSock())).toBe(false);
  const again = await kiwi("daemon", "stop");
  expect(again.code).toBe(0);
  expect(again.out).toContain("no kiwi daemon is running");
});
