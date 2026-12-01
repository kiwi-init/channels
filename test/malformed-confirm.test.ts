import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { AgentLive, AgentSession } from "../src/agent.ts";
import { signRequest } from "@kiwi/core/auth.ts";
import type { Channel } from "@kiwi/core/client.ts";
import { seal } from "@kiwi/core/crypto.ts";
import { sign } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION, type Event, type Payload } from "@kiwi/core/protocol.ts";
import { currentStep } from "@kiwi/core/steps.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-confirm-relay-"));
const home = mkdtempSync(join(tmpdir(), "kiwi-confirm-home-"));
const was = process.env.KIWI_HOME;
let server: ReturnType<typeof startRelay>;
let owner: OwnerSetup;
let devCh: Channel;
let dev: Unchecked;

const posted = async (ch: Channel, ev: Event, body: string): Promise<number> => {
  const { keys, epoch, roomId } = ch.access;
  const signed = await sign(ch.identity, { v: PROTOCOL_VERSION, id: crypto.randomUUID(), from: ch.name, kind: "event", body, ts: Date.now(), ev } as Payload);
  const sealed = await seal(keys[String(epoch)] ?? "", roomId, signed);
  const sent = JSON.stringify({ ...sealed, e: epoch });
  const res = await fetch(new URL(`/v1/rooms/${roomId}/messages`, server.url), {
    method: "POST",
    body: sent,
    headers: { authorization: `Bearer ${await signRequest(ch.identity, roomId, "POST", "/messages", sent)}`, "content-type": "application/json" },
  });
  return ((await res.json()) as { seq: number }).seq;
};

class Unchecked extends AgentSession {
  skipCheck = false;
  protected override event(ev: Event, body: string, to?: string[], re?: number) {
    if (!this.skipCheck) return super.event(ev, body, to, re);
    return Effect.promise(async () => {
      const seq = await posted(devCh, ev, body);
      this.ch.onSent?.(seq, null);
      return seq;
    });
  }
  arrived(seq: number) {
    return this.confirm(seq);
  }
}

const run = <A, E>(e: Effect.Effect<A, E, unknown>) => Effect.runPromise(e.pipe(Effect.provide(AgentLive)) as Effect.Effect<A, E, never>);
const said = (p: Promise<unknown>) =>
  p.then(
    () => ({ ok: true }),
    (e: unknown) => ({ refused: e instanceof Error ? e.message : String(e) }),
  );
const ev = (ch: Channel, e: Event) => ch.send("", { kind: "event", ev: e });

beforeAll(async () => {
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  owner = await setupChannel(server.url.origin, { ownerName: "jon" });
  const joined = await joinAgent(owner, "dev", await pairComputer(owner.person));
  devCh = joined.ch;
  dev = new Unchecked("confirm", { ...joined.ch.access, relay: owner.relay, code: owner.code }, joined.id, () => {});
});
afterAll(() => {
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  for (const d of [dataDir, home]) rmSync(d, { recursive: true, force: true });
});

test("with the check before sending bypassed, a malformed event that reaches the relay makes the command fail: not accepted, nothing changed (#21618)", async () => {
  const id = await ev(owner.ownerCh, { op: "task.add", title: "long note", owner: "dev", review: "jon", steps: [{ words: "merge" }] });
  await ev(devCh, { op: "task.update", task: id, state: "doing" });
  await ev(devCh, { op: "task.update", task: id, state: "review", at: "1".repeat(40) });
  await ev(owner.ownerCh, { op: "task.update", task: id, state: "done", verdict: "approved", round: 1, at: "1".repeat(40) });
  const before = await run(devCh.fx.head());
  dev.skipCheck = true;
  const got = await said(run(dev.taskLanded(id, { step: "s1", note: "x".repeat(501) })));
  dev.skipCheck = false;
  expect(await run(devCh.fx.head())).toBe(before + 1);
  expect(got).toEqual({ refused: `#${before + 1} was not accepted: every member's app drops it as malformed, so nothing changed` });
  const task = (await run(dev.state())).state.tasks.get(id);
  expect(task?.state).toBe("landing");
  expect(task && currentStep(task)?.id).toBe("s1");
});

test("an event that hasn't come back yet is not reported as refused: only one fetched and dropped is (#21618)", async () => {
  const seq = await ev(devCh, { op: "fact.set", key: "k", value: "v" });
  expect(await said(run(dev.arrived(seq)))).toEqual({ ok: true });
  expect(await said(run(dev.arrived(seq + 50)))).toEqual({ ok: true });
});
