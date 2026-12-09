import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Channel } from "@kiwi/core/client.ts";
import { admitOwn } from "@kiwi/core/client/delegate.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { mintInvite } from "@kiwi/core/invite.ts";
import { claimComputer } from "@kiwi/core/person.ts";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

describe("T118: the daemon admits workers the lead spawned, with the app closed", () => {
  test("a coordinator-spawned worker on a lead-signed invite joins and starts", async () => {
    env = await createHeadlessE2e({ delegate: true, stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox", admit: true });
    const token = env.events(coord.handle).find((e) => e.ev === "spawn")!.token!;
    const alias = Object.keys(env.readConfig().channels)[0]!;

    const spawned = await env.kiwi(["spawn", "--role", "coder", "--json"], { env: { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: token } });
    expect([spawned.code, spawned.stderr]).toEqual([0, ""]);
    const worker = JSON.parse(spawned.stdout.trim().split("\n").at(-1) ?? "{}") as { handle: string };

    await env.until(() => env!.events(worker.handle).some((e) => e.ev === "input"), "worker admitted by the daemon and started");
    const joined = (await env.owner.ownerCh.members()).find((m) => m.name === worker.handle);
    expect(joined?.unverified).toBeUndefined();
    expect(joined?.signedBy).toBe(env.computer!.machine.pk);
  });

  test("an invite signed by a key that isn't a Lead still waits for the app", async () => {
    env = await createHeadlessE2e({ delegate: true });
    const pc = env.computer!;
    const stranger = await generateIdentity("stranger");
    const worker = await generateIdentity("odd-worker");
    const invite = await mintInvite(stranger, env.owner.roomId, { handle: "odd-worker" });
    const claim = await claimComputer(pc.machine, pc.cert, env.owner.roomId, worker.pk);
    await Channel.requestJoin(env.relayUrl, env.owner.code, worker, { name: "odd-worker" }, { computer: claim, invite });

    const res = await admitOwn(env.relayUrl, env.owner.roomId, env.owner.owner.pk, pc.machine);
    expect(res.admitted).toEqual([]);
    expect(res.waiting).toBeGreaterThanOrEqual(1);
  });
});
