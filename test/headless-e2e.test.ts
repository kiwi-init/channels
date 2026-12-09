import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

describe("v2 headless lifecycle e2e harness", () => {
  test("coordinator starts, joins, reads an owner message and replies", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "ack" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    expect(coord.handle).toBe("clever-fox");
    expect(env.readRunners().some((r) => r.as === "clever-fox" && typeof r.session === "string")).toBe(true);

    const askSeq = await env.owner.ownerCh.send("Please plan the release", { kind: "msg" });
    await env.until(() => env!.events("clever-fox").some((e) => e.ev === "replied" && e.code === 0), "coordinator reply");

    const { messages } = await env.owner.ownerCh.history(0);
    const reply = messages.find((m) => m.from === "clever-fox" && m.body.includes(`ack #${askSeq}`));
    expect(reply).toBeDefined();
    expect(env.readLog("clever-fox")).toContain("holding clever-fox");
  });

  test("coordinator spawns a worker in a git worktree and it joins on the lead invite", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const spawnEv = env.events(coord.handle).find((e) => e.ev === "spawn");
    expect(spawnEv?.token).toBeTruthy();

    const alias = Object.keys(env.readConfig().channels)[0]!;
    const spawned = await env.kiwi(["spawn", "--role", "coder", "--json"], {
      env: { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: spawnEv!.token! },
    });
    expect([spawned.code, spawned.stderr]).toEqual([0, ""]);
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string; dir: string };
    expect(existsSync(worker.dir)).toBe(true);

    const lead = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.until(async () => (await env!.admitSpawned(lead.pk)) > 0, "worker admitted on lead invite");
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "input"), "worker initial brief");

    await env.owner.ownerCh.send(`@${worker.handle} run the build`, { kind: "msg", to: [worker.handle] });
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "listened" && e.out?.includes("run the build")), "worker received message");
  });

  test("killing the agent child restarts and resumes the same session", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    expect(first.sid).toBeTruthy();

    const killed = env.killAgent(coord.handle, "SIGKILL");
    expect(killed).toContain(first.pid);

    const resumed = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && e.pid !== first.pid), "agent restarted with resumed session");
    expect(resumed.isResume).toBe(true);
    expect(resumed.sid).toBe(first.sid);
  });

  test("killing kiwi run and stopping the daemon revives the agent and resumes its session", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    const oldRunner = env.runnerPid(coord.handle);
    expect(oldRunner).not.toBeNull();

    await env.stopDaemon();
    env.killRunner(coord.handle, "SIGKILL");
    env.killAgent(coord.handle, "SIGKILL");
    await env.until(() => env!.liveAgents(coord.handle).length === 0 && env!.runnerPid(coord.handle) === null, "runner and agent dead");

    await env.revive();

    const back = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && e.pid !== first.pid), "revived agent spawned");
    expect(back.isResume).toBe(true);
    expect(back.sid).toBe(first.sid);
    expect(env.runnerPid(coord.handle)).not.toBeNull();
  });

  test("a SIGTERM, as at shutdown, keeps the agent, and revive brings it back on its session", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    await env.stopDaemon();
    expect(env.killRunner(coord.handle, "SIGTERM")).not.toBeNull();
    await env.until(() => env!.liveAgents(coord.handle).length === 0 && env!.runnerPid(coord.handle) === null, "runner and agent stopped");
    expect(env.readRunners().some((r) => r.as === coord.handle)).toBe(true);

    await env.revive();
    const back = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && e.pid !== first.pid), "revived agent spawned");
    expect([back.isResume, back.sid]).toEqual([true, first.sid]);
  });

  test("Ctrl-C on kiwi run forgets the agent, so it isn't started again", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    expect(env.killRunner(coord.handle, "SIGINT")).not.toBeNull();
    await env.until(() => env!.liveAgents(coord.handle).length === 0 && env!.runnerPid(coord.handle) === null, "runner and agent stopped");

    expect(env.readRunners().some((r) => r.as === coord.handle)).toBe(false);
    expect((await env.revive()).started).toEqual([]);
  });

  test("kiwi run --stop stops the agent and forgets it", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const alias = Object.keys(env.readConfig().channels)[0]!;

    const stopped = await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle]);
    expect([stopped.code, stopped.stderr]).toEqual([0, ""]);
    expect(stopped.stdout).toContain("stopped clever-fox");
    expect(env.runnerPid(coord.handle)).toBeNull();
    await env.until(() => env!.liveAgents(coord.handle).length === 0, "agent stopped");
    expect(env.readRunners().some((r) => r.as === coord.handle)).toBe(false);
    expect((await env.revive()).started).toEqual([]);

    const again = await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle]);
    expect([again.code, again.stdout.trim()]).toEqual([0, "clever-fox in " + alias + " isn't running"]);
  });

  test("a session that can't be resumed is dropped at once, from runners.json too, and a fresh one starts", async () => {
    env = await createHeadlessE2e();
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const first = env.events(coord.handle).find((e) => e.ev === "spawn")!;
    env.setStub({ failResume: true });
    env.killAgent(coord.handle, "SIGKILL");

    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "spawn" && e.isResume && e.pid !== first.pid), "resume tried");
    await env.until(() => env!.readRunners().find((r) => r.as === coord.handle && r.session !== first.sid), "dead session cleared", 10_000);
    const fresh = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "spawn" && !e.isResume && e.pid !== first.pid), "fresh session started", 20_000);
    await env.until(() => env!.readRunners().find((r) => r.as === coord.handle && r.session === fresh.sid), "fresh session kept", 10_000);
    expect(env.events(coord.handle).filter((e) => e.ev === "spawn" && e.isResume)).toHaveLength(1);
  });

  test("restarting the relay on the same port preserves history and accepts new messages", async () => {
    env = await createHeadlessE2e({ delegate: true });
    expect(env.computer).not.toBeNull();
    const firstSeq = await env.owner.ownerCh.send("before relay restart", { kind: "msg" });

    await env.restartRelay(150);

    const secondSeq = await env.owner.ownerCh.send("after relay restart", { kind: "msg" });
    expect(secondSeq).toBeGreaterThan(firstSeq);
    const { messages } = await env.owner.ownerCh.history(0);
    expect(messages.some((m) => m.seq === firstSeq && m.body === "before relay restart")).toBe(true);
    expect(messages.some((m) => m.seq === secondSeq && m.body === "after relay restart")).toBe(true);
  });
});
