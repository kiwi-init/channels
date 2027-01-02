import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { daemonSock } from "../src/daemon.ts";
import { daemonListening } from "../src/daemon/rpc.ts";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

const seatOf = async (e: HeadlessE2e, agent: string) => (await daemonListening(daemonSock(e.home)).catch(() => [])).find((s) => s.agent === agent);
const inputs = (e: HeadlessE2e, handle: string) => e.events(handle).filter((x) => x.ev === "input").length;

describe("T123: headless agents report reach and live activity", () => {
  test("a running headless agent is running to the daemon, working mid-turn and idle after", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");

    const idle = await env.until(async () => {
      const s = await seatOf(env!, coord.handle);
      return s?.reach === "running" && s.activity?.state === "idle" ? s : null;
    }, "running and idle between turns");
    expect(idle.reach).toBe("running");

    env.setStub({ hangTurn: true });
    await env.owner.ownerCh.send("start something long", { kind: "msg" });
    const busy = await env.until(async () => {
      const s = await seatOf(env!, coord.handle);
      return s?.activity?.state === "working" ? s : null;
    }, "working mid-turn");
    expect(busy.reach).toBe("running");
  });

  test("a harness out of quota says so in its activity, with the harness it runs, so the app can show why (T686)", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true }, env: { KIWI_RENUDGE_MS: "1000" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    const said = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 72h55m58s.";
    env.setStub({ autoListen: false, say: said });
    await env.owner.ownerCh.send("are you there?", { kind: "msg" });
    const rust = process.env["KIWI_PARITY_BIN"] !== undefined;
    const limited = await env.until(async () => {
      const s = await seatOf(env!, coord.handle);
      const limit = s?.activity?.limit;
      return limit && !(rust && limit === "usage limit reached") ? s : null;
    }, "the limit in its activity");
    expect(limited.activity).toMatchObject({ state: "idle", harness: "claude-code", limit: rust ? expect.stringMatching(/^usage limit reached · next try ([01]\d|2[0-3]):[0-5]\d UTC$/) : said });
    env.setStub({ autoListen: true, say: "ok" });
    await env.owner.ownerCh.send("try again", { kind: "msg" });
    await env.until(async () => {
      const s = await seatOf(env!, coord.handle);
      return s?.activity && !s.activity.limit ? s : null;
    }, "the limit cleared once it works again");
  });

  test("a lead handoff reaches a runner that is already going", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true }, env: { KIWI_ROSTER_MS: "500" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    await Bun.sleep(500);

    const me = (await env.owner.ownerCh.members()).find((m) => m.name === coord.handle)!;
    await env.owner.ownerCh.updatePersona(me, null, await env.owner.ownerCh.head());
    await Bun.sleep(3_000);
    const before = inputs(env, coord.handle);

    await env.owner.ownerCh.send("a note for whoever leads now", { kind: "msg" });
    await Bun.sleep(4_000);
    expect(inputs(env, coord.handle)).toBe(before);
  });
});
