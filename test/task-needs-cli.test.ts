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

describe("T94: kiwi task add --needs, task who and task edit, end to end", () => {
  test("a task that needs what no agent has is filed with its needs, task who says so, and an edit clears them", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "first turn listened");
    const token = env.events(coord.handle).find((e) => e.ev === "spawn")!.token!;
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const as = { env: { KIWI_CHANNEL: alias, KIWI_AS: coord.handle, KIWI_SEAT_TOKEN: token } };
    const ask = await env.owner.ownerCh.send("we need a windows build", { kind: "msg" });

    const added = await env.kiwi(["task", "add", "Windows installer", "--ask", String(ask), "--needs", "Windows, x64"], as);
    expect([added.code, added.stderr]).toEqual([0, ""]);
    const id = /added (T\d+)/.exec(added.stdout)![1]!;

    const shown = await env.kiwi(["task", "show", id], as);
    expect(shown.stdout).toContain("needs: windows, x64");
    const who = await env.kiwi(["task", "who", id], as);
    expect(who.stdout).toContain("needs windows, x64: 0 of 1 agent fit");
    expect(who.stdout).toContain("nobody here has everything it needs");
    expect(who.stdout).toContain(`kiwi invite --needs windows,x64 --task ${id}`);
    const assign = await env.kiwi(["task", "assign", id], as);
    expect(assign.code).not.toBe(0);
    expect(assign.stderr).toContain(`kiwi invite --needs windows,x64 --task ${id} offers one`);

    const edited = await env.kiwi(["task", "edit", id, "--needs", ""], as);
    expect(edited.stdout).toContain("needs (none)");
    const after = await env.kiwi(["task", "who", id], as);
    expect(after.stdout).not.toContain("needs");
    process.stderr.write(`\n--- task who, as the coordinator saw it ---\n${who.stdout}\n`);
  });
});
