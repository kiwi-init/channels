import { afterAll, beforeAll, expect, jest, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChannelIdentityView } from "../desktop/src/bridge.ts";
import { Keyring, type KeyHost } from "../desktop/src/keyring.ts";
import { acceptSeat, movedRelay, publicChannel, settleSeat, STILL_MAKING, withAccess } from "../desktop/src/seats.ts";
import { Channel } from "@kiwi/core/client.ts";
import { omit } from "@kiwi/core/omit.ts";
import { startRelay } from "../src/relay/bun.ts";
import { memoryBudget } from "./check.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "mc-create-"));
let server: ReturnType<typeof startRelay>;
let relay: string;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, githubPush: async (repo, token) => ({ ok: true, value: token === "ghu_plans" ? repo : null }) });
  relay = server.url.origin;
});
afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

function memHost(opts: { relay?: () => string; failSaveWithAccess?: boolean } = {}): { host: KeyHost; store: { seats: ChannelIdentityView[]; saves: ChannelIdentityView[] } } {
  const store = { seats: [] as ChannelIdentityView[], saves: [] as ChannelIdentityView[] };
  const host: KeyHost = {
    relay: opts.relay ?? (() => relay),
    seats: () => store.seats,
    save: async (entry) => {
      store.saves.push(entry);
      if (opts.failSaveWithAccess && entry.access) throw new Error("the disk is full");
      store.seats = acceptSeat(store.seats, entry);
    },
    access: async (code, pk, access) => void (store.seats = withAccess(store.seats, code, pk, access)),
    forget: async (code) => void (store.seats = store.seats.filter((c) => c.code !== code)),
    settle: async (code, how) => {
      const next = settleSeat(store.seats, code, how, host.relay());
      if (!next) return false;
      const entry = next.find((c) => c.code === code);
      if (entry) store.saves.push(entry);
      if (opts.failSaveWithAccess && entry?.access) throw new Error("the disk is full");
      store.seats = next;
      return true;
    },
    prove: async () => null,
    githubToken: async () => null,
    person: () => null,
    mine: () => null,
    budget: memoryBudget(),
  };
  return { host, store };
}

test("the owner key is saved before the relay hears of the channel", async () => {
  const { host, store } = memHost();
  const made = await new Keyring(host).create("plans", null, null);
  expect(store.saves.map((s) => ({ creating: s.creating === true, access: !!s.access, code: s.code === made.code }))).toEqual([
    { creating: true, access: false, code: true },
    { creating: false, access: true, code: true },
  ]);
  expect(store.seats).toHaveLength(1);
  expect(store.seats[0]!.creating).toBeUndefined();
});

test("a save that fails after the relay made the channel leaves the owner key, and the next start finishes the seat", async () => {
  const failing = memHost({ failSaveWithAccess: true });
  await expect(new Keyring(failing.host).create("plans", null, null)).rejects.toThrow("the disk is full");
  expect(failing.store.seats).toHaveLength(1);
  expect(failing.store.seats[0]!.creating).toBe(true);

  const { host, store } = memHost();
  store.seats = failing.store.seats;
  const again = new Keyring(host);
  await again.finishCreating();
  expect(store.seats).toHaveLength(1);
  expect(store.seats[0]!.creating).toBeUndefined();
  expect(store.seats[0]!.access).toBeTruthy();
  const members = await again.call(store.seats[0]!.code!, "members");
  expect(members.find((m) => m.owner)?.pk).toBe(store.seats[0]!.pk);
});

test("a create that never reached the relay keeps its key, marked once the relay says it has no such channel, and is finished if the relay has it later", async () => {
  const offline = memHost({ relay: () => "http://127.0.0.1:9" });
  const failing = new Keyring(offline.host);
  await expect(failing.create("plans", null, null)).rejects.toThrow();
  failing.stopAll();
  expect(offline.store.seats).toMatchObject([{ creating: true, unanswered: true }]);
  expect(publicChannel(offline.store.seats[0]!)).toMatchObject({ unanswered: true, name: "plans" });

  const { host, store } = memHost();
  store.seats = offline.store.seats;
  const keyring = new Keyring(host);
  await keyring.finishCreating();
  await keyring.finishCreating();
  const [failed] = offline.store.seats;
  if (!failed) throw new Error("the seat is gone");
  const left = omit(failed, "unanswered");
  expect(store.seats).toEqual([{ ...left, unmade: true }]);
  expect(store.saves).toHaveLength(1);
  expect(publicChannel(store.seats[0]!)).toMatchObject({ unmade: true, name: "plans" });

  await Channel.create(relay, { name: left.idName!, pk: left.pk, sk: left.sk, xpk: left.xpk!, xsk: left.xsk! }, { name: "human", role: "owner" }, [], left.roomId!, null, "plans");
  await keyring.finishCreating();
  expect(store.seats).toHaveLength(1);
  expect(store.seats[0]).toMatchObject({ pk: left.pk, sk: left.sk });
  expect(store.seats[0]!.access).toBeTruthy();
  expect(store.seats[0]).not.toHaveProperty("unmade");
  expect(store.seats[0]).not.toHaveProperty("creating");
});

async function unmade() {
  const offline = memHost({ relay: () => "http://127.0.0.1:9" });
  const failing = new Keyring(offline.host);
  await expect(failing.create("plans", null, null)).rejects.toThrow();
  failing.stopAll();
  const { host, store } = memHost();
  store.seats = offline.store.seats;
  const keyring = new Keyring(host);
  await keyring.finishCreating();
  const seat = store.seats[0]!;
  const appears = () => Channel.create(relay, { name: seat.idName!, pk: seat.pk, sk: seat.sk, xpk: seat.xpk!, xsk: seat.xsk! }, { name: "human", role: "owner" }, [], seat.roomId!, null, "plans");
  return { host, store, keyring, seat, code: seat.code!, appears };
}

test("deleting the key of a half-made channel never takes one that got finished meanwhile", async () => {
  const { store, keyring, code, appears } = await unmade();
  await appears();
  await keyring.finishCreating();
  await expect(keyring.deleteUnmade(code)).rejects.toThrow("its key was kept");
  expect(store.seats[0]!.access).toBeTruthy();
});

test("an answer that comes after the key was deleted brings nothing back", async () => {
  const { host, store, keyring, code, appears } = await unmade();
  await appears();
  let first = true;
  const slow = new Keyring({
    ...host,
    settle: async (c, how) => {
      if (first) {
        first = false;
        await keyring.deleteUnmade(code);
      }
      return host.settle(c, how);
    },
  });
  await slow.finishCreating();
  expect(first).toBe(false);
  expect(store.seats).toEqual([]);
});

test("an answer from the relay the app has left finishes the channel there, and one from another relay changes nothing", async () => {
  const { store, seat, code } = await unmade();
  const made = await new Keyring(memHost().host).create("other", null, null);
  const access = { ...made.access!, keys: {} };
  const elsewhere = "https://elsewhere.example";
  const moved = movedRelay(store.seats, relay, elsewhere);
  expect(settleSeat(moved, code, { kind: "made", pk: seat.pk, relay, access }, elsewhere)).toMatchObject([{ relay, pk: seat.pk, access }]);
  expect(settleSeat(moved, code, { kind: "made", pk: seat.pk, relay: elsewhere, access }, elsewhere)).toBeNull();
  expect(settleSeat(moved, code, { kind: "unmade", pk: "other", relay }, elsewhere)).toBeNull();
});

test("a creation whose relay doesn't answer is listed, keeps its key, and is finished without a restart once the relay is back", async () => {
  let at = relay;
  let answer = () => new Response("no", { status: 503 });
  const { host, store } = memHost({ relay: () => at });
  const broken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer() });
  const { store: old, seat, code, appears } = await unmade();
  const asked = omit(seat, "unmade");
  store.seats = [asked];
  const keyring = new Keyring(host);
  try {
    at = broken.url.origin;
    await keyring.finishCreating();
    await keyring.finishCreating();
    expect(store.seats).toEqual([{ ...asked, unanswered: true }]);
    expect(store.saves).toHaveLength(1);
    await expect(keyring.deleteUnmade(code)).rejects.toThrow("its key was kept");
    expect(store.seats).toHaveLength(1);

    const elsewhere = [403, 404].map((status) => () => new Response("<h1>Sign in to this network</h1>", { status }));
    const refused = [
      { status: 404, tag: "NotFound" },
      { status: 403, tag: "Forbidden" },
      { status: 403, tag: "NotMember" },
      { status: 401, tag: "Unauthorized" },
    ].map(
      ({ status, tag }) =>
        () =>
          Response.json({ error: "no", tag }, { status }),
    );
    for (const other of [...elsewhere, ...refused]) {
      answer = other;
      await keyring.finishCreating();
      expect(store.seats).toEqual([{ ...asked, unanswered: true }]);
      await expect(keyring.deleteUnmade(code)).rejects.toThrow("its key was kept");
    }

    answer = () => Response.json({ error: "no such channel", tag: "ChannelGone" }, { status: 404 });
    await keyring.finishCreating();
    expect(store.seats).toEqual([{ ...asked, unmade: true }]);
    answer = () => new Response("no", { status: 503 });
    await keyring.finishCreating();
    expect(store.seats).toEqual([{ ...asked, unmade: true }]);

    store.seats = [asked];
    await keyring.finishCreating();
    await appears();
    at = relay;
    keyring.nudge();
    for (let i = 0; i < 200 && !store.seats[0]?.access; i++) await Bun.sleep(20);
    expect(store.seats).toMatchObject([{ pk: seat.pk, sk: seat.sk, code }]);
    expect(store.seats[0]!.access).toBeTruthy();
    for (const mark of ["unanswered", "unmade", "creating"]) expect(store.seats[0]).not.toHaveProperty(mark);
    expect(old.seats).toHaveLength(1);
  } finally {
    keyring.stopAll();
    await broken.stop(true);
  }
});

test("a creation refused by something between the app and its relay keeps the key, one the relay refuses doesn't", async () => {
  let tagged = false;
  const between = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => (tagged ? Response.json({ error: "not allowed", tag: "Forbidden" }, { status: 403 }) : new Response("<h1>Sign in to this network</h1>", { status: 403 })),
  });
  const { host, store } = memHost({ relay: () => between.url.origin });
  const keyring = new Keyring(host);
  try {
    await expect(keyring.create("plans", null, null)).rejects.toThrow();
    expect(store.seats).toMatchObject([{ creating: true, unanswered: true, name: "plans" }]);
    tagged = true;
    await expect(keyring.create("notes", null, null)).rejects.toThrow("not allowed");
    expect(store.seats.map((s) => s.name)).toEqual(["plans"]);
  } finally {
    keyring.stopAll();
    await between.stop(true);
  }
});

test("a creation the relay says it already has keeps its key and is finished", async () => {
  const { host, store } = memHost();
  const keyring = new Keyring(host);
  const create = Channel.create;
  const twice = spyOn(Channel, "create").mockImplementation(async (...args: Parameters<typeof create>) => {
    await create.apply(Channel, args);
    return create.apply(Channel, args);
  });
  try {
    await expect(keyring.create("plans", null, null)).rejects.toThrow("channel already exists");
    expect(store.seats).toMatchObject([{ creating: true, unanswered: true, name: "plans" }]);
    await keyring.finishCreating();
    expect(store.seats).toHaveLength(1);
    expect(store.seats[0]!.access).toBeTruthy();
  } finally {
    twice.mockRestore();
    keyring.stopAll();
  }
});

async function heldRelay(
  run: (at: Awaited<ReturnType<typeof unmade>> & { asked: ChannelIdentityView; asks: string[]; answers: (() => void)[]; after: (ms: number) => Promise<number> }) => Promise<void>,
) {
  const made = await unmade();
  const asks: string[] = [];
  const answers: (() => void)[] = [];
  jest.useFakeTimers();
  const resume = spyOn(Channel, "resume").mockImplementation((_relay, code) => {
    asks.push(code);
    return new Promise((_, fail) => answers.push(() => fail(new TypeError("no relay"))));
  });
  const settled = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
    return asks.length;
  };
  const after = (ms: number) => {
    jest.advanceTimersByTime(ms);
    return settled();
  };
  try {
    await run({ ...made, asked: omit(made.seat, "unmade"), asks, answers, after });
  } finally {
    resume.mockRestore();
    jest.useRealTimers();
  }
}

test("signing out ends the asking: a late answer changes and starts nothing, and signing in asks again", async () => {
  await heldRelay(async ({ host, store, asked, answers, after }) => {
    let out = false;
    store.seats = [asked];
    const keyring = new Keyring({ ...host, signedOut: () => out });
    void keyring.finishCreating();
    expect(await after(0)).toBe(1);
    out = true;
    keyring.quiet();
    answers[0]!();
    expect(await after(600_000)).toBe(1);
    expect(store.seats).toEqual([asked]);
    void keyring.finishCreating();
    keyring.nudge();
    expect(await after(600_000)).toBe(1);

    out = false;
    void keyring.finishCreating();
    expect(await after(0)).toBe(2);
    answers[1]!();
    await after(0);
    expect(store.seats).toEqual([{ ...asked, unanswered: true }]);
    expect(await after(15_000)).toBe(3);
    out = true;
    keyring.quiet();
    out = false;
    void keyring.finishCreating();
    expect(await after(0)).toBe(4);
    answers[2]!();
    answers[3]!();
    await after(0);
    keyring.quiet();
    expect(await after(600_000)).toBe(4);
  });
});

test("signing out ends a check on its way: no signed request leaves after it, even once the relay answers", async () => {
  const { host, store, seat, appears } = await unmade();
  await appears();
  const asked = omit(seat, "unmade");
  store.seats = [asked];
  const paths: string[] = [];
  let hold = true;
  let release: () => void = () => {};
  const held = new Promise<void>((done) => (release = done));
  const between = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const { pathname, search } = new URL(req.url);
      paths.push(pathname.replace(/^.*\//, ""));
      const answer = await fetch(new URL(pathname + search, relay), { headers: req.headers });
      const body = await answer.text();
      if (hold) await held;
      return new Response(body, { status: answer.status, headers: { "content-type": "application/json" } });
    },
  });
  const keyring = new Keyring({ ...host, relay: () => between.url.origin });
  try {
    const checking = keyring.finishCreating();
    for (let i = 0; i < 200 && !paths.length; i++) await Bun.sleep(10);
    expect(paths).toEqual(["info"]);
    keyring.quiet();
    release();
    await checking;
    await Bun.sleep(200);
    expect(paths).toEqual(["info"]);
    expect(store.seats).toEqual([asked]);

    hold = false;
    await keyring.finishCreating();
    expect(paths).toEqual(["info", "info", "keys"]);
  } finally {
    keyring.stopAll();
    await between.stop(true);
  }
});

const whileCreating: [string, (keyring: Keyring, sign: (out: boolean) => void) => void, number][] = [
  ["the app stopped", (keyring) => keyring.stopAll(), 0],
  ["signing out", (_, sign) => sign(true), 0],
  ["signing out and in again", (_, sign) => (sign(true), sign(false)), 1],
];

test.each(whileCreating)("a creation that fails after %s keeps its key, and is checked again only by an app that is signed in", async (_, meanwhile, checks) => {
  await heldRelay(async ({ host, store, after }) => {
    store.seats = [];
    let out = false;
    let refuse: () => void = () => {};
    const create = spyOn(Channel, "create").mockImplementation(() => new Promise((_, fail) => (refuse = () => fail(new TypeError("no relay")))));
    try {
      const keyring = new Keyring({ ...host, signedOut: () => out });
      const made = keyring.create("plans", null, null).catch((e: unknown) => e);
      for (let i = 0; i < 200 && !create.mock.calls.length; i++) await new Promise((r) => setImmediate(r));
      meanwhile(keyring, (now) => {
        out = now;
        if (out) keyring.quiet();
        else void keyring.finishCreating();
      });
      refuse();
      expect(await made).toBeInstanceOf(TypeError);
      expect(store.seats).toMatchObject([{ creating: true, unanswered: true }]);
      expect(await after(600_000)).toBe(checks);
      keyring.stopAll();
    } finally {
      create.mockRestore();
    }
  });
});

test("asking again by itself is only for a channel without an answer, and one question at a time is enough", async () => {
  await heldRelay(async ({ host, store, seat, asked, asks, answers, after }) => {
    store.seats = [seat, { ...asked, code: "waiting", unanswered: true }];
    const keyring = new Keyring(host);
    void keyring.finishCreating();
    void keyring.finishCreating();
    expect(await after(0)).toBe(1);
    answers[0]!();
    await after(0);
    answers[1]!();
    await after(0);
    expect(asks).toEqual([seat.code!, "waiting"]);
    await after(15_000);
    expect(asks).toEqual([seat.code!, "waiting", "waiting"]);
    keyring.stopAll();
  });
});

test("the app asks a silent relay again by itself, and stops when it is told to", async () => {
  jest.useFakeTimers();
  try {
    const { host, store } = memHost();
    const { seat } = await unmade();
    const asked = omit(seat, "unmade");
    store.seats = [asked];
    let asks = 0;
    const resume = spyOn(Channel, "resume").mockImplementation(async () => {
      asks++;
      throw new TypeError("no relay");
    });
    try {
      const keyring = new Keyring(host);
      await keyring.finishCreating();
      const after = async (ms: number) => {
        jest.advanceTimersByTime(ms);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        return asks;
      };
      expect(await after(14_000)).toBe(1);
      expect(await after(1_000)).toBe(2);
      expect(await after(29_000)).toBe(2);
      expect(await after(1_000)).toBe(3);
      keyring.stopAll();
      expect(await after(600_000)).toBe(3);
    } finally {
      resume.mockRestore();
    }
  } finally {
    jest.useRealTimers();
  }
});

test("only a channel the relay doesn't have can be deleted this way", async () => {
  const { host } = memHost();
  const keyring = new Keyring(host);
  const { code } = await keyring.create("plans", null, null);
  await expect(keyring.deleteUnmade(code!)).rejects.toThrow("its key was kept");
});

test("asking to join a half-made channel never replaces its owner's key, whatever name asks", async () => {
  const { store, keyring, seat, code, appears } = await unmade();
  await appears();
  for (const name of [seat.idName!, "somebody"]) await expect(keyring.requestJoin(code, name)).rejects.toThrow(STILL_MAKING);
  const asks = { label: "somebody", pk: "other", sk: "other", code, requestId: "r" };
  expect(() => acceptSeat(store.seats, asks)).toThrow(STILL_MAKING);
  expect(() => acceptSeat(store.seats, { ...asks, pk: seat.pk, sk: seat.sk })).toThrow(STILL_MAKING);
  expect(store.seats).toEqual([seat]);
});

test("a channel still being created is left to its own create", async () => {
  const { host, store } = memHost();
  let during: Promise<void> | undefined;
  const save = host.save;
  const keyring: Keyring = new Keyring({
    ...host,
    save: async (entry) => {
      await save(entry);
      during ??= keyring.finishCreating();
      await during;
    },
  });
  await keyring.create("plans", null, null);
  expect(store.saves.some((s) => s.unmade)).toBe(false);
  expect(store.seats[0]!.access).toBeTruthy();
});

test("the owner's GitHub token goes to the relay only to connect repos, never to clear them", async () => {
  const { host } = memHost();
  let asked = 0;
  const keyring = new Keyring({ ...host, githubToken: async () => (asked++, "ghu_plans") });
  const { code } = await keyring.create("plans", null, null);
  if (!code) throw new Error("the channel was made without a join code");
  await keyring.call(code, "setGithubRepos", []);
  expect(asked).toBe(0);
  await keyring.call(code, "setGithubRepos", ["kiwi/plans"]);
  expect(asked).toBe(1);
});
