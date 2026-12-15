// Scheduled tasks through the CLI: --tz on its own moves a task to another zone, and a zone given twice is refused.

import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(60_000);
const dataDir = mkdtempSync(join(tmpdir(), "mc-sched-relay-"));
const home = mkdtempSync(join(tmpdir(), "mc-sched-home-"));
const claudeDir = mkdtempSync(join(tmpdir(), "mc-sched-claude-"));
let server: ReturnType<typeof startRelay>;
beforeAll(() => void (server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir })));
afterAll(() => {
  server.stop(true);
  for (const d of [dataDir, home, claudeDir]) rmSync(d, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = spawnOwned(kiwiCmd(args), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: server.url.origin, CLAUDE_CONFIG_DIR: claudeDir, CLAUDECODE: args[0] === "--as" && args[1] === "human" ? "" : "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function ok(...args: string[]): Promise<string> {
  const r = await run(...args);
  if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")}: ${r.err}`);
  return r.out;
}

test("--tz alone moves a scheduled task to another zone at the same time, keeping its words", async () => {
  await ok("create", "proj", "--as", "lead");
  expect(await ok("--as", "human", "schedule", "digest", "--when", "weekdays 09:00", "--tz", "America/Sao_Paulo", "Post the digest")).toContain("weekdays 09:00 tz=America/Sao_Paulo");

  expect(await ok("--as", "human", "schedule", "digest", "--tz", "Europe/Paris")).toContain('updated "digest": weekdays 09:00 tz=Europe/Paris');
  const listed = await ok("schedule");
  expect(listed).toContain("digest: weekdays 09:00 tz=Europe/Paris");
  expect(listed).toContain("Post the digest");

  const twice = await run("--as", "human", "schedule", "digest", "--when", "daily 10:00 tz=UTC", "--tz", "Asia/Tokyo");
  expect(twice.code).toBe(1);
  expect(twice.err).toContain("give the zone once");
  expect(await ok("schedule")).toContain("digest: weekdays 09:00 tz=Europe/Paris");

  const bad = await run("--as", "human", "schedule", "digest", "--tz", "Mars/Base");
  expect(bad.code).toBe(1);
  expect(bad.err).toContain('not "weekdays 09:00 --tz Mars/Base"');

  const none = await run("--as", "human", "schedule", "nightly", "--tz", "UTC");
  expect(none.code).toBe(2);
  expect(none.err).toContain('no scheduled task "nightly"');
});
