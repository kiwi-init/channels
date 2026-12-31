import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { isEnded } from "@kiwi/core/finished.ts";
import { fold, rosterOf } from "@kiwi/core/state.ts";
import { turnsOf } from "@kiwi/core/turns.ts";
import { createHeadlessE2e, type HeadlessE2e } from "./headless-e2e.ts";

setDefaultTimeout(90_000);

let env: HeadlessE2e | null = null;

afterEach(async () => {
  if (!env) return;
  const current = env;
  env = null;
  await current.close();
});

const git = (dir: string, ...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" }).stdout.trim();

describe("T100: each headless turn records its session and commit in the room's history", () => {
  test("a finished turn posts a quiet turn event with the session id, the HEAD commit and when", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    const turns = async () => (await env!.owner.ownerCh.history(0)).messages.filter((m) => m.from === coord.handle && m.ev?.op === "turn");
    const [first] = await env.until(async () => ((await turns()).length ? await turns() : null), "the first turn's record");
    const ev = first!.ev as { op: "turn"; session: string; at: number; commit?: string; branch?: string; ok?: boolean; harness?: string };
    expect(ev.session.length).toBeGreaterThan(0);
    expect(ev.harness).toBe("claude");
    expect(ev.ok).toBe(true);
    expect(Math.abs(ev.at - Date.now())).toBeLessThan(60_000);
    const head = git(coord.dir, "rev-parse", "HEAD");
    if (head) expect(ev.commit).toBe(head);

    const askSeq = await env.owner.ownerCh.send("one more turn", { kind: "msg" });
    await env.until(async () => (await turns()).length >= 2, `a second turn after #${askSeq}`);
    const state = fold((await env.owner.ownerCh.history(0)).messages, rosterOf(await env.owner.ownerCh.members()), Date.now());
    expect(state.members.get(coord.handle)?.turn?.session).toBe(ev.session);
    const listed = turnsOf((await env.owner.ownerCh.history(0)).messages, { seats: new Set([coord.handle]) });
    expect(listed.length).toBeGreaterThanOrEqual(2);
    expect(listed[0]).toMatchObject({ seat: coord.handle, session: ev.session, commit: ev.commit ?? null, harness: "claude" });
  });

  test("an agent that is started again no longer counts as ended", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true } });
    await env.owner.ownerCh.send("", { kind: "event", ev: { op: "fact.set", key: "ended.clever-fox", value: "its work is done" } });
    const ended = async () => isEnded(fold((await env!.owner.ownerCh.history(0)).messages, rosterOf(await env!.owner.ownerCh.members()), Date.now()), "clever-fox");
    expect(await ended()).toBe(true);
    await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(async () => !(await ended()), "its end no longer counts");
  });

  test("a turn that ends just before the runner is stopped is still recorded (T686)", async () => {
    env = await createHeadlessE2e({ stub: { autoListen: true }, env: { KIWI_POLL_MS: "30000" } });
    const coord = await env.spawnCoordinator({ handle: "clever-fox" });
    await env.until(() => env!.events(coord.handle).some((e) => e.ev === "listened"), "the first turn listened");
    await Bun.sleep(1_500);
    const alias = Object.keys(env.readConfig().channels)[0]!;
    const stopped = await env.kiwi(["run", "--stop", "-c", alias, "--as", coord.handle]);
    expect(stopped.code).toBe(0);
    await env.until(() => env!.seatHolder(coord.handle) === null, "the runner stopped");
    const turns = (await env.owner.ownerCh.history(0)).messages.filter((m) => m.from === coord.handle && m.ev?.op === "turn");
    expect(turns.length).toBe(1);
  });
});
