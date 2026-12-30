import { describe, expect, test } from "bun:test";

import { endAfterFailure, quitOnce, type QuitSteps } from "../desktop/src/quit-once.ts";

function quitting(own: Partial<QuitSteps> = {}): { mayEnd: () => boolean; did: string[]; ended: Promise<void> } {
  const did: string[] = [];
  let ended = (): void => {};
  const end = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const step = (name: keyof QuitSteps, run: () => unknown): unknown => {
    did.push(name);
    return run();
  };
  const mayEnd = quitOnce({
    stopWork: () => void step("stopWork", own.stopWork ?? (() => {})),
    flushKeys: async () => void (await step("flushKeys", own.flushKeys ?? (async () => {}))),
    keysStopped: () => void did.push("keysStopped"),
    look: async () => void (await step("look", own.look ?? (async () => {}))),
    log: (e) => void did.push(`log ${e instanceof Error ? e.message : String(e)}`),
    quit: () => {
      did.push(`quit ${mayEnd()}`);
      ended();
    },
  });
  return { mayEnd, did, ended: end };
}

const fails = (what: string) => (): never => {
  throw new Error(what);
};

describe("quitting", () => {
  test("ends the app after the keys are saved and the unpacked copy is looked at", async () => {
    const q = quitting();
    expect(q.mayEnd()).toBe(false);
    await q.ended;
    expect(q.did).toEqual(["stopWork", "flushKeys", "keysStopped", "look", "quit true"]);
  });

  test("a second quit during the look waits, and nothing runs twice", async () => {
    let seen = (): void => {};
    const looked = new Promise<void>((resolve) => {
      seen = resolve;
    });
    let looking = (): void => {};
    const began = new Promise<void>((resolve) => {
      looking = resolve;
    });
    const q = quitting({
      look: () => {
        looking();
        return looked;
      },
    });
    expect(q.mayEnd()).toBe(false);
    expect(q.mayEnd()).toBe(false);
    await began;
    expect(q.mayEnd()).toBe(false);
    seen();
    await q.ended;
    expect(q.did).toEqual(["stopWork", "flushKeys", "keysStopped", "look", "quit true"]);
  });

  test("still ends when a step fails, and logs it", async () => {
    const work = quitting({ stopWork: fails("a busy file") });
    work.mayEnd();
    await work.ended;
    expect(work.did).toEqual(["stopWork", "log a busy file", "flushKeys", "keysStopped", "look", "quit true"]);
    const look = quitting({ look: fails("no answer") });
    look.mayEnd();
    await look.ended;
    expect(look.did).toEqual(["stopWork", "flushKeys", "keysStopped", "look", "log no answer", "quit true"]);
  });

  test("keys that couldn't be saved are logged, and don't count as stopped on purpose", async () => {
    const q = quitting({ flushKeys: fails("not saved") });
    q.mayEnd();
    await q.ended;
    expect(q.did).toEqual(["stopWork", "flushKeys", "log not saved", "look", "quit true"]);
  });
});

test("after a failed start the message comes first, and the app ends only when the keyring calls have ended", async () => {
  const seen: string[] = [];
  let written = (): void => {};
  const ended = endAfterFailure({
    say: () => void seen.push("say"),
    end: () => new Promise<void>((resolve) => (written = resolve)),
    log: (e) => void seen.push(`log ${String(e)}`),
    exit: () => void seen.push("exit"),
  });
  await Bun.sleep(5);
  expect(seen).toEqual(["say"]);
  written();
  await ended;
  expect(seen).toEqual(["say", "exit"]);
});

test("a message that can't be shown or a store that fails late still lets the app end", async () => {
  const seen: string[] = [];
  await endAfterFailure({
    say: () => {
      throw new Error("no display");
    },
    end: () => Promise.reject(new Error("no store")),
    log: (e) => void seen.push(`log ${(e as Error).message}`),
    exit: () => void seen.push("exit"),
  });
  expect(seen).toEqual(["log no display", "log no store", "exit"]);
});
