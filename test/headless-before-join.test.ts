import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { personaOf } from "@kiwi/core/personality.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

describe("T121: a coordinator sees what was said while it was joining", () => {
  test("a message the owner posts before the coordinator is let in reaches its first turn", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox", admit: false });
    const askSeq = await env.owner.ownerCh.send("build me a todo app", { kind: "msg" });
    await Bun.sleep(1_000);

    await env.admitByNonce(coord.nonce, personaOf(PRESETS.find((p) => p.id === "lead")!));
    const heard = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "listened"), "first listen");
    expect(heard.out).toContain(`#${askSeq}`);
    expect(heard.out).toContain("build me a todo app");
  });

  test("a message from well before the join stays read", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true }, env: { KIWI_JOIN_SLACK_MS: "500" } });
    const oldSeq = await env.owner.ownerCh.send("old news", { kind: "msg" });
    await Bun.sleep(1_500);
    const coord = await env.spawnCoordinator({ handle: "clever-fox", admit: false });
    const askSeq = await env.owner.ownerCh.send("the real ask", { kind: "msg" });
    await env.admitByNonce(coord.nonce, personaOf(PRESETS.find((p) => p.id === "lead")!));
    const heard = await env.until(() => env!.events(coord.handle).find((e) => e.ev === "listened"), "first listen");
    expect(heard.out).toContain(`#${askSeq}`);
    expect(heard.out).not.toContain("old news");
    expect(oldSeq).toBeLessThan(askSeq);
  });
});
