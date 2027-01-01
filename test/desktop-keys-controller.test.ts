import { describe, expect, test } from "bun:test";

import type { KeysReply, KeysRequest } from "../desktop/src/bridge.ts";
import { FLUSH_MS, keysController, LATE, LATE_BEATS, PULSE_MS, RESTARTED, SILENT_MS, type KeysClock, type KeysDeps, type KeysFrame, type KeysWorker, UNSAVED } from "../desktop/src/keys-controller.ts";
import type { KeysAnswer, KeysAsk } from "../desktop/src/keys-host.ts";
import type { FromWorker, ToWorker } from "../desktop/src/keys-shim.ts";

interface FakeWorker extends KeysWorker {
  got: ToWorker[];
  send(m: FromWorker): void;
  exit(): void;
  killed: boolean;
}

function fakeWorker(): FakeWorker {
  let onMessage: (m: FromWorker) => void = () => {};
  let onExit: () => void = () => {};
  const w: FakeWorker = {
    got: [],
    killed: false,
    post: (m) => void w.got.push(m),
    onMessage: (fn) => void (onMessage = fn),
    onExit: (fn) => void (onExit = fn),
    kill: () => {
      w.killed = true;
      onExit();
    },
    send: (m) => onMessage(m),
    exit: () => onExit(),
  };
  return w;
}

interface FakeClock extends KeysClock {
  at: number;
  waits: number[];
  run(): void;
}

function fakeClock(): FakeClock {
  let next = 1;
  const timers = new Map<number, () => void>();
  const c: FakeClock = {
    at: 0,
    waits: [],
    now: () => c.at,
    later: (fn, ms) => {
      const id = next++;
      timers.set(id, fn);
      c.waits.push(ms);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clear: (t) => void timers.delete(t as unknown as number),
    run: () => {
      const due = [...timers.values()];
      timers.clear();
      for (const fn of due) fn();
    },
  };
  return c;
}

const req = (id: number): KeysRequest => ({ id, op: "nudge" }) as KeysRequest;
const send = (id: number): KeysRequest => ({ id, op: "call", code: "room", name: "send", args: ["hello"] });
const ok = (id: number): KeysReply => ({ id, ok: true, value: null });

function setup(answer: KeysDeps["answer"] = (_m, done) => done()) {
  const workers: FakeWorker[] = [];
  const frames: KeysFrame[] = [];
  const troubles: string[] = [];
  const clock = fakeClock();
  const pulse = fakeClock();
  const keys = keysController({
    spawn: () => {
      const w = fakeWorker();
      workers.push(w);
      return w;
    },
    init: () => ({ type: "init", relay: "https://r.example", dir: "/data", indexes: [], seats: [], person: null, mine: [], signedOut: false }),
    answer,
    trouble: (text) => void troubles.push(text),
    toPage: (f) => void frames.push(f),
    clock,
    pulse,
  });
  const last = (): FakeWorker => workers.at(-1) as FakeWorker;
  return { keys, workers, frames, troubles, clock, pulse, last };
}

const settled = (p: Promise<unknown>, ms = 50): Promise<string> => Promise.race([p.then(() => "answered"), new Promise<string>((r) => setTimeout(() => r("unanswered"), ms))]);

const SESSION = "0123456789abcdef0123456789abcdef";

describe("the keys Worker, from main", () => {
  test("init goes first, and requests made before the Worker is up wait, then go over one port for their page", async () => {
    const s = setup();
    const early = s.keys.request(SESSION, req(1));
    s.keys.start();
    expect(s.last().got).toEqual([
      { to: "host", m: { type: "init", relay: "https://r.example", dir: "/data", indexes: [], seats: [], person: null, mine: [], signedOut: false } },
      { to: "host", m: { type: "port" }, port: 1 },
      { to: "port", port: 1, data: req(1) },
    ]);
    s.last().send({ from: "port", port: 1, data: ok(1) });
    expect(await early).toEqual(ok(1));
  });

  test("a push goes to the page with its session, and a reply or push from a port that isn't the page's is dropped", async () => {
    const s = setup();
    s.keys.start();
    const r = s.keys.request(SESSION, req(1));
    s.last().send({ from: "port", port: 1, data: { sub: 1, event: null } });
    s.last().send({ from: "port", port: 9, data: { sub: 2, event: null } });
    s.last().send({ from: "port", port: 9, data: ok(1) });
    s.last().send({ from: "port", port: 1, data: ok(1) });
    expect(await r).toEqual(ok(1));
    expect(s.frames).toEqual([{ session: SESSION, push: { sub: 1, event: null } }]);
  });

  test("a new session closes the old port, so its follows stop, and the old page's waiting requests are dropped, never answered", async () => {
    const s = setup();
    s.keys.start();
    const old = s.keys.request(SESSION, req(1));
    const fresh = "fedcba9876543210fedcba9876543210";
    void s.keys.request(fresh, req(1));
    expect(s.last().got.slice(-3)).toEqual([
      { to: "close", port: 1 },
      { to: "host", m: { type: "port" }, port: 2 },
      { to: "port", port: 2, data: req(1) },
    ]);
    s.last().send({ from: "port", port: 1, data: ok(1) });
    expect(await settled(old)).toBe("unanswered");
  });

  test("a page that's gone: its port closes, its waiting and queued requests are dropped unanswered, a late reply for it goes nowhere, and no restart frame is sent for it", async () => {
    const s = setup();
    s.keys.start();
    const waiting = s.keys.request(SESSION, req(1));
    s.keys.pageGone();
    expect(s.last().got.at(-1)).toEqual({ to: "close", port: 1 });
    s.last().send({ from: "port", port: 1, data: ok(1) });
    s.last().send({ from: "port", port: 1, data: { sub: 1, event: null } });
    expect(await settled(waiting)).toBe("unanswered");
    s.last().exit();
    const queued = s.keys.request(SESSION, req(2));
    s.keys.pageGone();
    s.clock.run();
    expect(await settled(queued)).toBe("unanswered");
    expect(s.frames).toEqual([]);
    expect(s.last().got).toEqual([{ to: "host", m: { type: "init", relay: "https://r.example", dir: "/data", indexes: [], seats: [], person: null, mine: [], signedOut: false } }]);
  });
  test("the Worker's asks are answered by the host, and an answer for a Worker that has gone is dropped", () => {
    const answers: ((extra?: KeysAnswer) => void)[] = [];
    const asked: KeysAsk[] = [];
    const s = setup((m, done) => {
      asked.push(m);
      answers.push(done);
    });
    s.keys.start();
    const first = s.last();
    first.send({ from: "host", m: { type: "githubToken", id: 7 } });
    answers[0]?.({ token: "t" });
    expect(first.got.at(-1)).toEqual({ to: "host", m: { type: "done", id: 7, token: "t" } });
    first.send({ from: "host", m: { type: "forget", id: 8, code: "c" } });
    first.exit();
    s.clock.run();
    answers[1]?.();
    expect(first.got.at(-1)).toEqual({ to: "host", m: { type: "done", id: 7, token: "t" } });
    expect(asked.map((m) => m.type)).toEqual(["githubToken", "forget"]);
  });

  test("a Worker that dies: waiting requests get the restart error, it comes back after 2 s, 4 s … up to 30 s, and after a minute up the wait is 1 s again", async () => {
    const s = setup();
    s.keys.start();
    const waiting = s.keys.request(SESSION, req(1));
    s.last().exit();
    expect(await waiting).toEqual({ id: 1, ok: false, error: { kind: "unreachable", message: RESTARTED, lost: "restart" } });
    for (let i = 0; i < 6; i++) {
      s.clock.run();
      s.last().exit();
    }
    expect(s.clock.waits).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
    s.clock.run();
    s.clock.at += 61_000;
    s.last().exit();
    expect(s.clock.waits.at(-1)).toBe(1_000);
    expect(s.workers.length).toBe(8);
  });

  test("a request made while the Worker is down never ran, so it goes to the new Worker, once; the one under way when it died isn't repeated (T3026)", async () => {
    const s = setup();
    s.keys.start();
    const under = s.keys.request(SESSION, send(1));
    s.last().exit();
    const meanwhile = s.keys.request(SESSION, send(2));
    s.clock.run();
    expect(await under).toEqual({ id: 1, ok: false, error: { kind: "unreachable", message: RESTARTED, lost: "restart" } });
    expect(s.last().got).toEqual([
      { to: "host", m: { type: "init", relay: "https://r.example", dir: "/data", indexes: [], seats: [], person: null, mine: [], signedOut: false } },
      { to: "host", m: { type: "port" }, port: 2 },
      { to: "port", port: 2, data: send(2) },
    ]);
    s.last().send({ from: "port", port: 2, data: ok(2) });
    expect(await meanwhile).toEqual(ok(2));
    s.last().exit();
    s.clock.run();
    expect(s.last().got.filter((m) => m.to === "port")).toEqual([]);
    expect(s.frames).toEqual([
      { session: SESSION, restart: true },
      { session: SESSION, restart: true },
    ]);
  });

  test("a page that reloaded during the downtime had no port on the dead Worker: its requests go to the new one, with no restart error and no restart frame (#789 round 2)", async () => {
    const s = setup();
    s.keys.start();
    void s.keys.request(SESSION, req(1));
    s.last().exit();
    s.keys.pageGone();
    const fresh = "fedcba9876543210fedcba9876543210";
    const reloaded = s.keys.request(fresh, { id: 1, op: "follow", code: "room", since: 0 } as KeysRequest);
    s.clock.run();
    expect(s.last().got.slice(1)).toEqual([
      { to: "host", m: { type: "port" }, port: 2 },
      { to: "port", port: 2, data: { id: 1, op: "follow", code: "room", since: 0 } },
    ]);
    s.last().send({ from: "port", port: 2, data: ok(1) });
    expect(await reloaded).toEqual(ok(1));
    expect(s.frames).toEqual([]);
  });

  test("a page whose Worker died before its first keys request: what it asked meanwhile goes to the new Worker, with no restart frame (#789 round 2)", async () => {
    const s = setup();
    s.keys.start();
    s.last().exit();
    const early = s.keys.request(SESSION, { id: 1, op: "follow", code: "room", since: 0 } as KeysRequest);
    s.clock.run();
    expect(s.last().got.slice(1)).toEqual([
      { to: "host", m: { type: "port" }, port: 1 },
      { to: "port", port: 1, data: { id: 1, op: "follow", code: "room", since: 0 } },
    ]);
    s.last().send({ from: "port", port: 1, data: ok(1) });
    expect(await early).toEqual(ok(1));
    expect(s.frames).toEqual([]);
  });

  test("a follow made while the Worker is down ends as one follow on the new Worker once the page follows again on restart (#789 round 1)", async () => {
    const s = setup();
    const follows: KeysRequest[] = [];
    let nextId = 1;
    const follow = (): Promise<KeysReply> => s.keys.request(SESSION, { id: nextId++, op: "follow", code: "room", since: 0 } as KeysRequest);
    s.keys.start();
    const first = s.keys.request(SESSION, req(99));
    s.last().send({ from: "port", port: 1, data: ok(99) });
    await first;
    s.last().exit();
    const during = follow();
    s.clock.run();
    expect((await during).ok).toBe(false);
    for (const f of s.frames) if ("restart" in f) void follow();
    for (const m of s.last().got) if (m.to === "port") follows.push(m.data as KeysRequest);
    expect(follows.map((f) => f.op)).toEqual(["follow"]);
  });
  test("a Worker that hangs without exiting is pinged, ended after a minute of silence, and comes back: waiting requests get the restart error (T1765)", async () => {
    const s = setup();
    s.keys.start();
    const hung = s.last();
    const waiting = s.keys.request(SESSION, req(1));
    const beat = () => {
      s.pulse.at += PULSE_MS;
      s.pulse.run();
    };
    beat();
    expect(hung.got.at(-1)).toEqual({ to: "host", m: { type: "ping" } });
    expect(hung.killed).toBe(false);
    for (let at = PULSE_MS; at < SILENT_MS; at += PULSE_MS) beat();
    expect(hung.killed).toBe(true);
    expect(await waiting).toEqual({ id: 1, ok: false, error: { kind: "unreachable", message: RESTARTED, lost: "restart" } });
    s.clock.run();
    expect(s.workers.length).toBe(2);
    expect(s.frames).toEqual([{ session: SESSION, restart: true }]);
    expect(s.last().killed).toBe(false);
  });

  test("a Worker that answers its pings, or says anything at all, is left alone", () => {
    const s = setup();
    s.keys.start();
    const w = s.last();
    for (let i = 0; i < 20; i++) {
      s.pulse.at += PULSE_MS;
      s.pulse.run();
      w.send(i % 2 ? { from: "host", m: { type: "pong", id: 0 } } : { from: "port", port: 99, data: ok(i) });
    }
    expect(w.killed).toBe(false);
    expect(s.workers.length).toBe(1);
  });

  test("follows, documents and what belongs to them don't go to the new Worker: the page opens those again itself (T3026)", async () => {
    const s = setup();
    s.keys.start();
    void s.keys.request(SESSION, req(1));
    s.last().exit();
    const asked: KeysRequest[] = [
      { id: 2, op: "follow", code: "room", since: 0 },
      { id: 3, op: "doc", code: "room", thread: "t", th: null },
      { id: 4, op: "docIn", sub: 9, update: "u" },
      { id: 5, op: "undoc", sub: 9 },
      { id: 6, op: "unfollow", sub: 8 },
    ];
    const replies = asked.map((r) => s.keys.request(SESSION, r));
    s.clock.run();
    for (const r of await Promise.all(replies)) expect(r).toMatchObject({ ok: false, error: { lost: "restart" } });
    expect(s.last().got.filter((m) => m.to === "port")).toEqual([]);
  });

  test("a request with no answer for five minutes is given up while the Worker lives on, says it may have gone through, and its late answer goes nowhere (T3026)", async () => {
    const s = setup();
    s.keys.start();
    const w = s.last();
    const stuck = s.keys.request(SESSION, send(1));
    const beat = (): void => {
      w.send({ from: "host", m: { type: "pong", id: 0 } });
      s.pulse.at += PULSE_MS;
      s.pulse.run();
    };
    for (let i = 1; i < LATE_BEATS; i++) beat();
    expect(await settled(stuck)).toBe("unanswered");
    beat();
    expect(LATE_BEATS * PULSE_MS).toBe(5 * 60_000);
    expect(await stuck).toEqual({ id: 1, ok: false, error: { kind: "unreachable", message: LATE, lost: "late" } });
    w.send({ from: "port", port: 1, data: ok(1) });
    expect(w.killed).toBe(false);
    expect(w.got.filter((m) => m.to === "port")).toHaveLength(1);
  });

  test("what the Worker says went wrong reaches the host, and the Worker stays (T3026)", () => {
    const s = setup();
    s.keys.start();
    s.last().send({ from: "host", m: { type: "trouble", id: 0, text: "Error: boom" } });
    expect(s.troubles).toEqual(["Error: boom"]);
    expect(s.workers).toHaveLength(1);
  });

  test("a computer that slept isn't taken for a hung Worker: the silence is counted from when it woke", () => {
    const s = setup();
    s.keys.start();
    const w = s.last();
    s.pulse.at += 8 * 60 * 60_000;
    s.pulse.run();
    expect(w.killed).toBe(false);
    expect(w.got.at(-1)).toEqual({ to: "host", m: { type: "ping" } });
    for (let at = 0; at < SILENT_MS; at += PULSE_MS) {
      s.pulse.at += PULSE_MS;
      s.pulse.run();
    }
    expect(w.killed).toBe(true);
  });

  test("quitting stops the pings", async () => {
    const s = setup();
    s.keys.start();
    const w = s.last();
    const done = s.keys.flush();
    w.send({ from: "host", m: { type: "flushed", id: 0 } });
    await done;
    const sent = w.got.length;
    s.pulse.at += SILENT_MS * 2;
    s.pulse.run();
    expect(w.got.length).toBe(sent);
    expect(s.workers.length).toBe(1);
  });

  test("tellKeys reaches the Worker that's up, and nothing while it's down", () => {
    const s = setup();
    s.keys.tell({ type: "nudge" });
    s.keys.start();
    s.keys.tell({ type: "relay", relay: "https://moved.example" });
    expect(s.last().got.at(-1)).toEqual({ to: "host", m: { type: "relay", relay: "https://moved.example" } });
  });
});

describe("quitting", () => {
  test("flush asks the Worker to write what it holds, ends it once it says flushed, and nothing restarts", async () => {
    const s = setup();
    s.keys.start();
    const w = s.last();
    const done = s.keys.flush();
    expect(w.got.at(-1)).toEqual({ to: "host", m: { type: "flush" } });
    w.send({ from: "host", m: { type: "flushed", id: 0 } });
    await done;
    expect(w.killed).toBe(true);
    expect(s.workers.length).toBe(1);
    expect(s.keys.open()).toBe(false);
    expect((await s.keys.request(SESSION, req(1))).ok).toBe(false);
  });

  test("a Worker that never says flushed is ended after 1 s, and the log says so", async () => {
    const s = setup();
    s.keys.start();
    const done = s.keys.flush();
    expect(s.clock.waits).toEqual([FLUSH_MS]);
    expect(s.troubles).toEqual([]);
    s.clock.run();
    await done;
    expect(s.troubles).toEqual([UNSAVED]);
    expect(s.last().killed).toBe(true);
    expect(s.workers.length).toBe(1);
  });

  test("a quit during the restart wait answers what a fresh page asked meanwhile, and starts no Worker after it (#789 round 3)", async () => {
    const s = setup();
    s.keys.start();
    s.last().exit();
    s.keys.pageGone();
    const fresh = s.keys.request("fedcba9876543210fedcba9876543210", req(1));
    await s.keys.flush();
    expect(await settled(fresh)).toBe("answered");
    expect(await fresh).toEqual({ id: 1, ok: false, error: { kind: "unreachable", message: "Channels is quitting" } });
    s.clock.run();
    expect(s.workers.length).toBe(1);
  });

  test("flush with no Worker up returns at once", async () => {
    const s = setup();
    await s.keys.flush();
    expect(s.workers.length).toBe(0);
  });
});
