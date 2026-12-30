import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { AgentLive, AgentSession } from "../src/agent.ts";
import type { Channel } from "@kiwi/core/client.ts";
import type { Event } from "@kiwi/core/protocol.ts";
import { currentStep } from "@kiwi/core/steps.ts";
import { landedLine } from "../src/cli/commands/task-steps.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-malformed-relay-"));
const home = mkdtempSync(join(tmpdir(), "kiwi-malformed-home-"));
const was = process.env.KIWI_HOME;
let server: ReturnType<typeof startRelay>;
let owner: OwnerSetup;
let devCh: Channel;
let dev: AgentSession;
const run = <A, E>(e: Effect.Effect<A, E, unknown>) => Effect.runPromise(e.pipe(Effect.provide(AgentLive)) as Effect.Effect<A, E, never>);
const said = (p: Promise<unknown>) =>
  p.then(
    () => ({ ok: true }),
    (e: unknown) => ({ refused: e instanceof Error ? e.message : String(e) }),
  );
const ev = (ch: Channel, e: Event) => ch.send("", { kind: "event", ev: e });
const head = () => run(devCh.fx.head());

beforeAll(async () => {
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  owner = await setupChannel(server.url.origin, { ownerName: "jon" });
  const joined = await joinAgent(owner, "dev", await pairComputer(owner.person));
  devCh = joined.ch;
  dev = new AgentSession("malformed", { ...joined.ch.access, relay: owner.relay, code: owner.code }, joined.id, () => {});
});
afterAll(() => {
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  for (const d of [dataDir, home]) rmSync(d, { recursive: true, force: true });
});

const landing = async (title: string): Promise<number> => {
  const id = await ev(owner.ownerCh, { op: "task.add", title, owner: "dev", review: "jon", steps: [{ words: "merge" }] });
  await ev(devCh, { op: "task.update", task: id, state: "doing" });
  await ev(devCh, { op: "task.update", task: id, state: "review", at: "1".repeat(40) });
  await ev(owner.ownerCh, { op: "task.update", task: id, state: "done", verdict: "approved", round: 1, at: "1".repeat(40) });
  return id;
};

test("a landing note over 500 characters is refused before sending, naming the limit and the length; the relay gets nothing and the step stays current (#21618)", async () => {
  const id = await landing("long note");
  const before = await head();
  const got = await said(run(dev.taskLanded(id, { step: "s1", note: "x".repeat(501) })));
  expect(got).toEqual({ refused: "a landing note is at most 500 characters; this one is 501; nothing was sent" });
  expect(await head()).toBe(before);
  const task = (await run(dev.state())).state.tasks.get(id);
  expect(task?.state).toBe("landing");
  expect(task && currentStep(task)?.id).toBe("s1");
  expect(task && landedLine(task, "s1")).toBe(`sent the end of step s1 of T${id}, but the task doesn't show it yet: check with kiwi task show T${id}`);
});

test("a landing note of exactly 500 characters ends the step and the task (#21618)", async () => {
  const id = await landing("short note");
  expect(await said(run(dev.taskLanded(id, { step: "s1", note: "x".repeat(500) })))).toEqual({ ok: true });
  const task = (await run(dev.state())).state.tasks.get(id);
  expect(task?.state).toBe("done");
  expect(task && currentStep(task)).toBeUndefined();
  expect(task && landedLine(task, "s1")).toBe(`ended step s1 of T${id}: T${id} is done`);
});

test("what was asked to be direct never goes out anywhere else, whatever its other options say (#3480)", async () => {
  const task = await ev(owner.ownerCh, { op: "task.add", title: "open work", owner: "dev" });
  const aside = await run(dev.send("between us", { to: ["jon"], dm: true, direct: "jon" }));
  const before = await head();
  const elsewhere = "wouldn't go to your direct thread with jon";
  const refusals: [string, () => Promise<unknown>][] = [
    [elsewhere, () => run(dev.send("KEEPSAFE", { to: ["jon"], direct: "jon" }))],
    [elsewhere, () => run(dev.send("KEEPSAFE", { to: ["jon"], direct: "jon", dm: true, task }))],
    [elsewhere, () => run(dev.send("KEEPSAFE", { to: ["*"], direct: "jon" }))],
    [elsewhere, () => run(dev.send("KEEPSAFE", { direct: "jon" }))],
    [`#${task} is`, () => run(dev.send("KEEPSAFE", { to: ["jon"], direct: "jon", dm: true, re: [task] }))],
    ["can't go with --dm", () => run(dev.send("KEEPSAFE", { to: ["jon"], direct: "jon", dm: true, esc: true, kind: "blocking" }))],
    ["can't go with --dm", () => run(dev.escalate("KEEPSAFE", undefined, undefined, { direct: "jon" }))],
    ["never goes into a shared doc", () => run(dev.sendToDoc("KEEPSAFE", { key: "main", th: "x" }, { to: ["jon"], direct: "jon" }))],
  ];
  for (const [why, sent] of refusals) expect(await said(sent())).toEqual({ refused: expect.stringContaining(why) });
  expect(await head()).toBe(before);
  expect(await said(run(dev.send("still between us", { to: ["jon"], direct: "jon", dm: true, re: [aside] })))).toEqual({ ok: true });
});
