import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

describe("T116: kiwi run survives relay drops, stops children on exit, and has no 60s revive blackout", () => {
  test("kiwi run survives a relay outage and delivers messages once the relay returns", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "back" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const runnerBefore = env.runnerPid(coord.handle);
    const agentBefore = env.liveAgents(coord.handle)[0];
    expect(runnerBefore).not.toBeNull();
    expect(agentBefore).toBeDefined();

    await env.stopRelay();
    await Bun.sleep(3_500);

    expect(env.runnerPid(coord.handle)).toBe(runnerBefore);
    expect(env.liveAgents(coord.handle)).toContain(agentBefore!);

    await env.startRelay();
    const askSeq = await env.owner.ownerCh.send("still here after restart?", { kind: "msg" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "replied" && e.code === 0), "reply after relay returned");

    const { messages } = await env.owner.ownerCh.history(0);
    expect(messages.some((m) => m.from === coord.handle && m.body.includes(`back #${askSeq}`))).toBe(true);
    expect(env.runnerPid(coord.handle)).toBe(runnerBefore);
    expect(env.liveAgents(coord.handle)).toContain(agentBefore!);
  });

  test("fatal exit stops the child agent even when it ignores stdin EOF", async () => {
    env = await createHeadlessE2e({ stub: { ignoreEof: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const agentPid = env.liveAgents(coord.handle)[0];
    expect(agentPid).toBeDefined();

    const member = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.owner.ownerCh.remove(member.pk);

    await env.until(() => env!.runnerPid(coord.handle) === null, "runner exited after removal");
    await env.until(() => env!.liveAgents(coord.handle).length === 0, "child agent stopped on fatal exit", 10_000);
    expect(env.liveAgents(coord.handle)).toEqual([]);
  });

  test("revive recovers immediately after back-to-back crashes without a 60s claimStart blackout", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const firstRunner = env.runnerPid(coord.handle)!;
    const firstAgent = env.liveAgents(coord.handle)[0]!;

    await env.stopDaemon();
    env.killRunner(coord.handle, "SIGKILL");
    env.killAgent(coord.handle, "SIGKILL");
    await env.until(() => env!.runnerPid(coord.handle) === null && env!.liveAgents(coord.handle).length === 0, "first death");

    await env.revive();
    const secondRunner = await env.until(() => {
      const p = env!.runnerPid(coord.handle);
      return p !== null && p !== firstRunner ? p : null;
    }, "first revive");
    const secondAgent = await env.until(() => env!.liveAgents(coord.handle).find((p) => p !== firstAgent), "first revived agent");

    await env.stopDaemon();
    env.killRunner(coord.handle, "SIGKILL");
    env.killAgent(coord.handle, "SIGKILL");
    await env.until(() => env!.runnerPid(coord.handle) === null && env!.liveAgents(coord.handle).length === 0, "second death");

    await env.revive();
    const thirdRunner = await env.until(() => {
      const p = env!.runnerPid(coord.handle);
      return p !== null && p !== secondRunner ? p : null;
    }, "second revive without 60s blackout");
    const thirdAgent = await env.until(() => env!.liveAgents(coord.handle).find((p) => p !== secondAgent), "second revived agent");
    expect(thirdRunner).not.toBe(secondRunner);
    expect(thirdAgent).not.toBe(secondAgent);
  });

  test("a runner revived while the relay is down connects once the relay returns", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "revived" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const firstRunner = env.runnerPid(coord.handle)!;
    const firstAgent = env.liveAgents(coord.handle)[0]!;

    await env.stopRelay();
    await env.stopDaemon();
    env.killRunner(coord.handle, "SIGKILL");
    env.killAgent(coord.handle, "SIGKILL");
    await env.until(() => env!.runnerPid(coord.handle) === null && env!.liveAgents(coord.handle).length === 0, "stopped while relay down");

    await env.revive();
    await Bun.sleep(1_500);
    await env.startRelay();

    const backAgent = await env.until(() => env!.liveAgents(coord.handle).find((p) => p !== firstAgent), "agent started once relay returned");
    expect(backAgent).toBeDefined();
    expect(env.runnerPid(coord.handle)).not.toBe(firstRunner);

    const askSeq = await env.owner.ownerCh.send("are you back?", { kind: "msg" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "replied" && e.code === 0), "reply from revived agent");
    const { messages } = await env.owner.ownerCh.history(0);
    expect(messages.some((m) => m.from === coord.handle && m.body.includes(`revived #${askSeq}`))).toBe(true);
  });
});
