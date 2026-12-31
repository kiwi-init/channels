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

const inputs = (e: HeadlessE2e, handle: string) => e.events(handle).filter((x) => x.ev === "input").length;

describe("T119: a headless coordinator never goes silent", () => {
  test("a turn that stops giving events is restarted, resuming the session, and the message still gets its answer", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "unstuck" }, env: { KIWI_TURN_STALL_MS: "3000" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const firstAgent = env.liveAgents(coord.handle)[0]!;
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);
    const before = inputs(env, coord.handle);

    env.setStub({ hangTurn: true });
    const askSeq = await env.owner.ownerCh.send("are you there?", { kind: "msg" });
    await env.until(() => inputs(env!, coord.handle) > before, "the nudge that hangs");
    env.setStub({ hangTurn: false });

    const back = await env.until(() => env!.liveAgents(coord.handle).find((p) => p !== firstAgent), "provider restarted after the stall");
    expect(env.events(coord.handle).some((e) => e.ev === "spawn" && e.pid === back && e.isResume)).toBe(true);
    await env.until(async () => (await env!.owner.ownerCh.history(0)).messages.some((m) => m.from === coord.handle && m.body.includes(`unstuck #${askSeq}`)), "answer after the restart");
    expect(env.readLog(coord.handle)).toContain("restarting it");
  });

  test("a failed turn that left the message unread is nudged again", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "retried" }, env: { KIWI_RENUDGE_MS: "1000" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const agent = env.liveAgents(coord.handle)[0]!;
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);
    const before = inputs(env, coord.handle);

    env.setStub({ failTurn: true });
    const askSeq = await env.owner.ownerCh.send("please answer", { kind: "msg" });
    await env.until(() => inputs(env!, coord.handle) > before, "the nudge whose turn fails");
    env.setStub({ failTurn: false });

    await env.until(async () => (await env!.owner.ownerCh.history(0)).messages.some((m) => m.from === coord.handle && m.body.includes(`retried #${askSeq}`)), "answer after the re-nudge");
    expect(env.liveAgents(coord.handle)).toContain(agent);
  });

  test("after 3 stalls on the same work it stops restarting, says so in the channel, and starts again on something new", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true, replyPrefix: "fresh" }, env: { KIWI_TURN_STALL_MS: "1500" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);

    env.setStub({ hangTurn: true });
    await env.owner.ownerCh.send("this one hangs", { kind: "msg" });
    const said = await env.until(async () => (await env!.owner.ownerCh.history(0)).messages.find((m) => m.from === coord.handle && m.body.includes("stopped restarting")), "stuck notice", 80_000);
    expect(said.body).toContain("hung 3 times");
    const spawns = env.events(coord.handle).filter((e) => e.ev === "spawn").length;
    await Bun.sleep(5_000);
    expect(env.events(coord.handle).filter((e) => e.ev === "spawn").length).toBe(spawns);

    env.setStub({ hangTurn: false });
    await env.owner.ownerCh.send("something new", { kind: "msg" });
    await env.until(() => env!.events(coord.handle).filter((e) => e.ev === "spawn").length > spawns, "started again once the work changed");
    await env.until(async () => (await env!.owner.ownerCh.history(0)).messages.some((m) => m.from === coord.handle && m.body.startsWith("fresh #")), "answer once the work changed");
  });

  test.skipIf(!!process.env["KIWI_PARITY_BIN"])("after 5 re-nudges on the same work it stops and says so in the channel", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true }, env: { KIWI_RENUDGE_MS: "200" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);
    const before = inputs(env, coord.handle);

    env.setStub({ failTurn: true });
    await env.owner.ownerCh.send("this keeps failing", { kind: "msg" });
    const said = await env.until(async () => (await env!.owner.ownerCh.history(0)).messages.find((m) => m.from === coord.handle && m.body.includes("is stuck")), "stuck notice", 60_000);
    expect(said.body).toContain("nudged 5 times");
    const sent = inputs(env, coord.handle);
    expect(sent - before).toBe(6);
    await Bun.sleep(3_000);
    expect(inputs(env, coord.handle)).toBe(sent);
  });

  const parity = !!process.env["KIWI_PARITY_BIN"];
  const notices = async (from: string) => (await env!.owner.ownerCh.history(0)).messages.filter((m) => m.from === from && m.body.includes("can't work"));
  const notice = (from: string) => env!.until(async () => (await notices(from))[0], "the notice", 60_000);
  const busyKimi = async (more: Record<string, string>) => {
    env = await createHeadlessE2e({ harness: "kimi", stub: { autoListen: true, replyPrefix: "free" }, env: { KIWI_RENUDGE_MS: "1000", ...more } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);
    return coord.handle;
  };
  const answers = async (from: string, seq: number) => {
    env!.setStub({ refuse: undefined });
    await env!.until(async () => (await env!.owner.ownerCh.history(0)).messages.some((m) => m.from === from && m.body.includes(`free #${seq}`)), "answer once it is free", 60_000);
  };

  test.skipIf(parity)("a Kimi that takes no message for a long time is reported once, with why, and tried again (#3498)", async () => {
    const kimi = await busyKimi({ KIWI_BUSY_LIMIT_MS: "50" });
    env!.setStub({ refuse: "stays" });
    const seq = await env!.owner.ownerCh.send("are you there?", { kind: "msg" });
    expect((await notice(kimi)).body).toContain("busy for a long time with work it started itself, and it takes no messages meanwhile");
    const sent = inputs(env!, kimi);
    await env!.until(() => inputs(env!, kimi) > sent + 1, "another try");
    expect(await notices(kimi)).toHaveLength(1);
    await answers(kimi, seq);
  });

  test.skipIf(parity)("the lead hears of a long wait also when that Kimi is already gone (#3498)", async () => {
    const kimi = await busyKimi({ KIWI_BUSY_LIMIT_MS: "50" });
    env!.setStub({ refuse: "exits" });
    const seq = await env!.owner.ownerCh.send("are you there?", { kind: "msg" });
    expect((await notice(kimi)).body).toContain("busy for a long time with work it started itself");
    await answers(kimi, seq);
    expect(await notices(kimi)).toHaveLength(1);
  });

  test.skipIf(parity)("a Kimi that refuses and exits three times in a row is reported (#3498)", async () => {
    const kimi = await busyKimi({});
    env!.setStub({ refuse: "exits" });
    const seq = await env!.owner.ownerCh.send("are you there?", { kind: "msg" });
    expect((await notice(kimi)).body).toContain("3 times in a row");
    await answers(kimi, seq);
    expect(await notices(kimi)).toHaveLength(1);
  });

  test("a harness out of quota is reported once, with what it said, and not nudged again (T686)", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true }, env: { KIWI_RENUDGE_MS: "1000" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);
    env.setStub({ autoListen: false, say: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 72h55m58s." });
    const before = inputs(env, coord.handle);
    await env.owner.ownerCh.send("are you there?", { kind: "msg" });
    const said = await env.until(async () => (await env!.owner.ownerCh.history(0)).messages.find((m) => m.from === coord.handle && m.body.includes("can't work")), "the quota notice", 60_000);
    expect(said.body).toContain(process.env["KIWI_PARITY_BIN"] ? "usage limit reached" : "Individual quota reached");
    await Bun.sleep(5_000);
    expect(inputs(env, coord.handle) - before).toBe(1);
    expect((await env.owner.ownerCh.history(0)).messages.filter((m) => m.from === coord.handle && m.body.includes("can't work")).length).toBe(1);
  });
});
