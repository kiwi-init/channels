import { spawnOwned, spawnOwnedSync } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(60_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-gate-relay-"));
const home = mkdtempSync(join(tmpdir(), "kiwi-gate-lead-"));
let server: ReturnType<typeof startRelay> | undefined;
let relay = "";

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});
afterAll(() => {
  server?.stop(true);
  for (const d of [dataDir, home]) rmSync(d, { recursive: true, force: true });
});

async function run(...args: string[]) {
  const p = spawnOwned(kiwiCmd(args), { cwd: home, env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function ok(...args: string[]): Promise<string> {
  const r = await run(...args);
  if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out;
}

describe("kiwi gate (flow step 3)", () => {
  let task = "";
  beforeAll(async () => {
    await ok("create", "gates", "--as", "lead", "--open");
    const said = await ok("--as", "human", "send", "ship the thing");
    const ask = /#(\d+)/.exec(said)![1]!;
    task = /T\d+/.exec(await ok("task", "add", "ship", "--ask", ask, "--start"))![0];
  });

  test("a command that exits 0 passes, and the task's thread says so", async () => {
    const r = await run("gate", "unit", "--task", task, "--run", "echo all good");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(new RegExp(`^${task}: gate unit passed in .* \\(exit 0: all good\\)`));
    expect(r.out).not.toMatch(/passed at [0-9a-f]{40}/);
    expect(await ok("task", "show", task)).toContain("gate unit passed");
  });

  test("a failing command fails the gate with its exit code and output, and ends the wait", async () => {
    const r = await run("gate", "lint", "--task", task, "--run", "echo broken >&2; exit 3");
    expect(r.code).toBe(1);
    expect(r.out).toContain("gate lint failed");
    expect(r.out).toContain("exit 3: broken");
    expect(await ok("task", "show", task)).not.toContain("waits: gate lint");
  });

  test("a command past its --timeout fails the gate, and stops everything it started", async () => {
    const mark = join(home, "gate-left-running");
    const started = Date.now();
    const r = await run("gate", "slow", "--task", task, "--run", `sleep 20; touch ${mark}`, "--timeout", "1s");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(r.code).toBe(1);
    expect(r.out).toContain("gate slow failed");
    expect(r.out).toContain("timed out after 1s");
    expect(await ok("task", "show", task)).not.toContain("waits: gate slow");
    const alive = spawnOwnedSync(["pgrep", "-f", `touch ${mark}`])
      .stdout.toString()
      .trim();
    expect(alive).toBe("");
  });

  test("stopping kiwi gate stops the command it runs too", async () => {
    const mark = join(home, "gate-stopped");
    const p = spawnOwned(kiwiCmd(["gate", "stopped", "--task", task, "--run", `sleep 20; touch ${mark}`]), {
      cwd: home,
      env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const until = Date.now() + 10_000;
    while (
      Date.now() < until &&
      !spawnOwnedSync(["pgrep", "-f", `touch ${mark}`])
        .stdout.toString()
        .trim()
    )
      await Bun.sleep(100);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(143);
    await Bun.sleep(300);
    expect(
      spawnOwnedSync(["pgrep", "-f", `touch ${mark}`])
        .stdout.toString()
        .trim(),
    ).toBe("");
  });

  test("any tool can push a result in, and bad input is refused", async () => {
    expect((await run("gate", "deploy", "--task", task, "--result", "pass", "v1.2", "is", "live")).out).toContain("gate deploy passed (v1.2 is live)");
    expect((await run("gate", "deploy", "--task", task, "--result", "fail")).code).toBe(1);
    expect((await run("gate", "Bad Name", "--task", task, "--result", "pass")).code).toBe(1);
    expect((await run("gate", "x", "--task", task, "--run", "true", "--result", "pass")).code).toBe(1);
    expect((await run("gate", "x", "--task", task, "--link", "ftp://nope")).code).toBe(1);
  });
});

describe("kiwi runner (flow steps 4 to 6)", () => {
  test("off by default, says so on a bad note, and plans once with --once", async () => {
    expect(await ok("runner", "--once")).toContain("flow is off");
    await ok("--as", "human", "note", "flow", "mode: on");
    expect(await ok("runner", "--once")).toContain("the flow note isn't JSON");
    await ok("--as", "human", "note", "flow", '{"mode":"dry","place":true,"land":true}');
    expect(await ok("runner", "--once")).toMatch(/nothing to do|would /);
    expect(await ok("lock")).toContain("flow-runner");
  });
});
