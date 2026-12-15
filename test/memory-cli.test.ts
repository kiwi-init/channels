import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(30_000);

describe("kiwi memory TOPIC for a note that isn't there", () => {
  const made = [mkdtempSync(join(tmpdir(), "kiwi-memory-cli-relay-"))];
  const scratch = (tag: string) => {
    const d = mkdtempSync(join(tmpdir(), `kiwi-memory-cli-${tag}-`));
    made.push(d);
    return d;
  };
  const owner = scratch("owner");
  const ivy = scratch("ivy");
  let server: ReturnType<typeof startRelay>;
  const run = async (home: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> => {
    const p = spawnOwned(kiwiCmd(args), {
      cwd: home,
      env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: server.url.origin, KIWI_NO_HOOKS: "1", CLAUDECODE: "" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out, err };
  };
  const ok = async (home: string, ...args: string[]): Promise<string> => {
    const r = await run(home, ...args);
    if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${r.code}: ${r.err}`);
    return r.out;
  };

  beforeAll(async () => {
    server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: made[0]! });
    const code = /join code: (\S+)/.exec(await ok(owner, "create", "memory", "--as", "boss"))![1]!;
    const joining = ok(ivy, "join", code, "--as", "ivy");
    let listed = "";
    const deadline = Date.now() + 20_000;
    while (!/(\d{3}-\d{3})\s+ivy\b/.test(listed)) {
      if (Date.now() > deadline) throw new Error("ivy's request never showed");
      await Bun.sleep(100);
      listed = await ok(owner, "--as", "human", "requests");
    }
    await ok(owner, "--as", "human", "approve", /(\d{3}-\d{3})\s+ivy\b/.exec(listed)![1]!, "--yes");
    await joining;
    await ok(ivy, "memory", "release-flow", "Tag RCs on v2, never main.");
    await ok(ivy, "memory", "deploy", "Friday.");
  });
  afterAll(() => {
    server.stop(true);
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });

  test("names the notes that share a word with it", async () => {
    const r = await run(ivy, "memory", "release");
    expect([r.code, r.err.trim()]).toEqual([2, 'kiwi: no memory note "release" yet; did you mean release-flow?: kiwi memory lists them']);
  });

  test("says only where the list is when nothing is close", async () => {
    const r = await run(ivy, "memory", "staging");
    expect([r.code, r.err.trim()]).toEqual([2, 'kiwi: no memory note "staging" yet: kiwi memory lists them']);
  });

  test("reads a note that is there", async () => {
    expect((await ok(ivy, "memory", "release-flow")).trim()).toBe("Tag RCs on v2, never main.");
  });

  test("refuses --ttl 0 instead of keeping the note for good", async () => {
    for (const args of [
      ["memory", "flaky", "retry once", "--ttl", "0"],
      ["note", "role.ivy", "builder", "--ttl", "0"],
    ]) {
      const r = await run(ivy, ...args);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("would forget it at once");
    }
    expect((await run(ivy, "memory", "flaky")).code).toBe(2);
  });

  test("keeps a note for the --ttl it is given", async () => {
    expect(await ok(ivy, "memory", "standup", "at 10", "--ttl", "2h")).toContain("for 2h");
  });
});
