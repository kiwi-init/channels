import { describe, expect, test } from "bun:test";

import type { DocEvent, FollowEvent, KeysAsk, KeysPort, KeysPush, KeysReply, WireError } from "../../../desktop/src/bridge.ts";
import { toWire } from "../../../desktop/src/wire.ts";
import { remoteOps } from "./channel-remote.ts";
import { refollowing } from "./refollow.ts";

const WAIT = 20;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const broke: WireError = { kind: "other", message: "no keys for that channel" };
const restarted: WireError = { kind: "unreachable", message: "restarted", lost: "restart" };

interface Asked {
  id: number;
  ask: KeysAsk;
  ok(): void;
  fail(error: WireError): void;
}

function keysProcess() {
  const asked: Asked[] = [];
  let push: (p: KeysPush) => void = () => {};
  let restart: () => void = () => {};
  const port: KeysPort = {
    request: (ask) =>
      new Promise<KeysReply>((done) => {
        const id = asked.length + 1;
        asked.push({ id, ask, ok: () => done({ id, ok: true, value: toWire(id) }), fail: (error) => done({ id, ok: false, error }) });
      }),
    onPush: (cb) => {
      push = cb;
      return () => {};
    },
    onRestart: (cb) => {
      restart = cb;
      return () => {};
    },
  };
  return {
    ops: remoteOps(port),
    asked,
    of: (op: KeysAsk["op"]) => asked.filter((a) => a.ask.op === op),
    say: (sub: number, e: FollowEvent) => push({ sub, event: toWire(e) }),
    restart: () => restart(),
  };
}

const following = () => {
  const k = keysProcess();
  const heard: string[] = [];
  const stop = refollowing(k.ops.follow, WAIT)("room", 0, (e) => void heard.push(e._tag));
  return { ...k, heard, stop };
};

describe("a follow in the keys process, from the page (T3026)", () => {
  test("one that fails before its answer arrives is told to the page and followed again", async () => {
    const k = following();
    k.say(1, { _tag: "Failed", error: broke });
    k.asked[0]!.ok();
    await sleep(WAIT * 3);
    expect(k.heard).toEqual(["Failed"]);
    expect(k.of("follow")).toHaveLength(2);
    k.stop();
  });

  test("what arrives before its answer is kept in order; what belongs to no follow is dropped", async () => {
    const k = following();
    k.say(1, { _tag: "Open" });
    k.say(77, { _tag: "Info" });
    k.say(1, { _tag: "Synced", head: 0 });
    k.asked[0]!.ok();
    await sleep(1);
    k.say(1, { _tag: "Roster" });
    expect(k.heard).toEqual(["Open", "Synced", "Roster"]);
    k.stop();
  });

  test("one that has failed isn't started by a restart too: there is one follow after it, not two", async () => {
    const k = following();
    k.asked[0]!.ok();
    await sleep(1);
    k.say(1, { _tag: "Failed", error: broke });
    k.restart();
    expect(k.of("follow")).toHaveLength(1);
    await sleep(WAIT * 3);
    expect(k.of("follow")).toHaveLength(2);
    k.stop();
  });

  for (const when of ["before", "after"] as const)
    test(`one that fails ${when} its answer is over: a late event doesn't reach the page, and stopping it asks for nothing`, async () => {
      const k = keysProcess();
      const heard: string[] = [];
      const stop = k.ops.follow("room", 0, (e) => void heard.push(e._tag));
      if (when === "after") k.asked[0]!.ok();
      await sleep(1);
      k.say(1, { _tag: "Failed", error: broke });
      k.say(1, { _tag: "Synced", head: 0 });
      if (when === "before") k.asked[0]!.ok();
      await sleep(1);
      k.say(1, { _tag: "Roster" });
      stop();
      expect(heard).toEqual(["Failed"]);
      expect(k.of("unfollow")).toEqual([]);
    });

  for (const order of ["before", "after"] as const)
    test(`one still waiting for its answer when the process restarts is followed once, with the lost answer ${order} the restart`, async () => {
      const k = following();
      if (order === "before") k.asked[0]!.fail(restarted);
      await sleep(1);
      k.restart();
      if (order === "after") k.asked[0]!.fail(restarted);
      await sleep(WAIT * 3);
      expect(k.of("follow")).toHaveLength(2);
      expect(k.heard).not.toContain("Failed");
      k.asked[1]!.ok();
      await sleep(1);
      k.say(2, { _tag: "Open" });
      expect(k.heard.at(-1)).toBe("Open");
      k.stop();
    });

  test("with an older app, whose lost answer looks like any failure, there is one follow too", async () => {
    const k = following();
    k.asked[0]!.fail({ kind: "unreachable", message: "restarted" });
    await sleep(1);
    k.restart();
    await sleep(WAIT * 3);
    expect(k.of("follow")).toHaveLength(2);
    k.stop();
  });

  test("one stopped while it waits for the restart stays stopped", async () => {
    const k = following();
    k.asked[0]!.fail(restarted);
    await sleep(1);
    k.stop();
    k.restart();
    await sleep(WAIT * 3);
    expect(k.of("follow")).toHaveLength(1);
  });
});

test("a document asked for while the keys process restarts is asked for again, not given up (T3026)", async () => {
  const k = keysProcess();
  const heard: DocEvent["_tag"][] = [];
  k.ops.doc("room", "thread", null, (e) => void heard.push(e._tag));
  k.asked[0]!.fail(restarted);
  await sleep(1);
  expect(heard).toEqual([]);
  k.restart();
  expect(heard).toEqual(["Down"]);
});
