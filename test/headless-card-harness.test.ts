import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { fold, rosterOf } from "@kiwi/core/state.ts";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

describe("T686: an agent the lead spawns says which harness runs it, also when the daemon admits it", () => {
  test("a worker admitted by this computer, with no owner-signed runs, still names its harness on its card", async () => {
    env = await createHeadlessE2e({ delegate: true, stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox", admit: true });
    const token = env.events(coord.handle).find((e) => e.ev === "spawn")!.token!;
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const spawned = await env.kiwi(["spawn", "--role", "coder", "--harness", "claude", "--model", "opus", "--json"], { env: { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: token } });
    expect([spawned.code, spawned.stderr]).toEqual([0, ""]);
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string };
    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "listened"), "the worker admitted by the daemon and listening");
    const member = await env.until(async () => {
      const { messages } = await env!.owner.ownerCh.history(0);
      const m = fold(messages, rosterOf(await env!.owner.ownerCh.members()), Date.now()).members.get(worker.handle);
      return m?.card ? m : null;
    }, "the worker's card");
    expect(member.runs?.harness ?? member.card?.harness).toBe("claude-code");
  });
});
