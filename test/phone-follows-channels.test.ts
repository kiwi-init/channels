import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bookClient } from "@kiwi/core/book.ts";
import { Channel } from "@kiwi/core/client.ts";
import { accountClient } from "@kiwi/core/account.ts";
import { AUTH_SKEW_MS } from "@kiwi/core/auth.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { certUntil, claimDevice, nextLink, readDeviceList, rootLink, type DeviceLink } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { tendOwned } from "../packages/app/src/approval-tend.ts";
import { placeList, postList } from "../packages/app/src/device-lists.ts";
import type { ChannelIdentityView, PublicPerson } from "../desktop/src/bridge.ts";
import { createDeviceHost, createEnrollee, type DeviceHost } from "../desktop/src/devices.ts";
import { useHost } from "../desktop/src/host.ts";
import { storeDeviceHost } from "../desktop/src/ipc/devices.ts";
import { Keyring } from "../desktop/src/keyring.ts";
import { answerKeys, type KeysAnswer, type KeysAsk } from "../desktop/src/keys-host.ts";
import { acceptSeat, channelAccess, settleSeat, withAccess } from "../desktop/src/seats.ts";
import { mutate, onChannelList, openStore, personPk, store } from "../desktop/src/store.ts";
import type { Push, Reply, Saved } from "../ios/engine/wire.ts";
import { startRelay } from "../src/relay/bun.ts";
import { devHumanAuth } from "../src/relay/human.ts";
import { memoryBudget } from "./check.ts";
import { fakeHost } from "./fake-host.ts";
import { joinPerson, setupChannel } from "./owner.ts";

setDefaultTimeout(90_000);

interface Engine {
  ask(json: string): Promise<string>;
  listen(next: (p: Push) => void): void;
}

let dataDir: string;
let server: ReturnType<typeof startRelay>;
let relay: string;
let engine: Engine;
const pushes: Push[] = [];

useHost(fakeHost().host);

const timers = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
const shorter =
  <R>(real: (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => R, pause: number, to: number) =>
  (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): R =>
    real(run, ms === pause ? to : ms, ...args);

beforeAll(async () => {
  globalThis.setTimeout = shorter(timers.setTimeout, 1_500, 50) as typeof setTimeout;
  globalThis.setInterval = shorter(timers.setInterval, 5_000, 250) as typeof setInterval;
  const entry = "../ios/engine/main.ts";
  await import(entry);
  engine = (globalThis as unknown as { kiwi: Engine }).kiwi;
  engine.listen((p) => void pushes.push(p));
});

afterAll(() => void Object.assign(globalThis, timers));

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-phone-follows-"));
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, human: devHumanAuth(), devNoRateLimits: true });
  relay = server.url.origin;
  await phone({ op: "start", saved: { relay, person: null, seats: [] } });
  pushes.length = 0;
});

afterEach(async () => {
  await phone({ op: "start", saved: { relay, person: null, seats: [] } });
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

async function phone<T>(request: object): Promise<T> {
  const reply = JSON.parse(await engine.ask(JSON.stringify(request))) as Reply;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

interface Desk {
  host: DeviceHost;
  ring: Keyring;
  channels(): ChannelIdentityView[];
  links(): DeviceLink[];
  person(): string;
}

const asked = (m: KeysAsk) => new Promise<KeysAnswer>((done, fail) => answerKeys(m, (extra) => (extra?.error ? fail(new Error(extra.error)) : done(extra ?? {}))));

const common = { githubToken: async () => null, mine: () => null, budget: memoryBudget() };

async function personDesk(user: string): Promise<Desk & { key: Identity }> {
  const person = await withExchangeKey(await generateIdentity("Jow"));
  openStore({ where: () => "/nowhere", load: () => ({ ok: true, file: { relayUrl: relay, signin: { access: `dev:${user}` } }, resave: false }), save: () => {} });
  mutate((s) => (s.person = { name: person.name, pk: person.pk, sk: person.sk, xpk: person.xpk!, xsk: person.xsk! }));
  const ring = new Keyring({
    relay: () => store.relayUrl,
    seats: () => store.channels,
    save: async (entry, approvedRequest) => void (await asked({ type: "save", id: 1, entry, approvedRequest })),
    access: async (code, pk, access) => void (await asked({ type: "access", id: 1, code, pk, access })),
    forget: async (code) => void (await asked({ type: "forget", id: 1, code })),
    settle: async (code, how) => (await asked({ type: "settle", id: 1, code, how })).settled === true,
    prove: async (code, memberPk) => (await asked({ type: "prove", id: 1, code, memberPk })).claim ?? null,
    person: personPk,
    ...common,
  });
  return { host: storeDeviceHost(), ring, channels: () => store.channels, links: () => store.deviceLinks ?? [], person: () => person.pk, key: person };
}

async function laterDesk(first: Desk, user: string): Promise<Desk & { restarted(): DeviceHost }> {
  const held: { device: Identity | null; links: DeviceLink[]; who: PublicPerson | null; seats: ChannelIdentityView[] } = { device: null, links: [], who: null, seats: [] };
  const base = { relayUrl: () => relay, token: async () => `dev:${user}`, who: () => held.who, label: () => "laptop", os: () => "Linux" };
  const enrollee = createEnrollee({ ...base, enrolled: (grant, device) => void Object.assign(held, { device, links: grant.links, who: grant.person }) });
  await enrollee.begin();
  const e = (await first.host.poll())!;
  await first.host.answer(e.id);
  await enrollee.status();
  const status = await enrollee.status();
  if (status?.stage !== "digits" || !status.digits) throw new Error(`no digits: ${JSON.stringify(status)}`);
  await first.host.confirm(e.id, status.digits);
  await enrollee.status();
  await enrollee.keep();
  const deps = {
    ...base,
    person: () => null,
    device: () => held.device,
    saveDevice: (d: Identity) => void (held.device = d),
    links: () => held.links,
    saveLinks: (l: DeviceLink[]) => void (held.links = l),
    channels: () => held.seats.flatMap((c) => (c.code ? [{ label: c.label, code: c.code }] : [])),
    wipe: () => {},
  };
  const ring = new Keyring({
    relay: () => relay,
    seats: () => held.seats,
    save: async (entry, approved) => void (held.seats = acceptSeat(held.seats, entry, approved)),
    access: async (code, pk, access) => void (held.seats = withAccess(held.seats, code, pk, access)),
    forget: async (code) => void (held.seats = held.seats.filter((c) => c.code !== code)),
    settle: async (code, how) => {
      const next = settleSeat(held.seats, code, how, relay);
      if (next) held.seats = next;
      return !!next;
    },
    prove: async (code, memberPk) => (held.device ? { device: await claimDevice(held.device, held.links, decodeJoinCode(code).roomId, memberPk) } : null),
    person: () => held.who?.pk ?? null,
    ...common,
  });
  return { host: createDeviceHost(deps), restarted: () => createDeviceHost(deps), ring, channels: () => held.seats, links: () => held.links, person: () => held.who!.pk };
}

const make = async (desk: Desk, user: string, name: string): Promise<string> => (await desk.ring.create(name, `dev:${user}`, { name: "Jow" })).code!;

async function letIn(desk: Desk): Promise<void> {
  const person = desk.person();
  for (const c of desk.channels()) {
    if (!c.code || channelAccess(c)?.ownerPk !== c.pk) continue;
    const code = c.code;
    await tendOwned(person, { autoApprove: (p) => desk.ring.call(code, "autoApprove", p, []), requests: (o) => desk.ring.call(code, "requests", o) });
  }
}

const kept = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
  clear: () => kept.clear(),
  key: () => null,
  length: 0,
};

async function tellChannels(desk: Desk): Promise<void> {
  const codes = desk.channels().flatMap((c) => (c.code && c.access ? [c.code] : []));
  for (const code of codes) await postList(code, desk.links(), link(desk, code));
  await placeList(codes, desk.links(), (code) => link(desk, code));
}

const finish = () => phone({ op: "enrollFinish" });

async function signInPhone(desk: Desk, user: string, finishing: () => Promise<unknown> = finish): Promise<void> {
  await desk.host.poll();
  await phone({ op: "enrollBegin", relay, label: "Pixel", os: "Android 16", user });
  const waiting = phone<{ digits: string }>({ op: "enrollWait" });
  let id: string | null = null;
  while (!id) {
    const e = await desk.host.poll();
    if (e) await desk.host.answer((id = e.id));
    else await Bun.sleep(50);
  }
  await desk.host.confirm(id, (await waiting).digits);
  await phone({ op: "enrollCheck" });
  await finishing();
}

const saved = (): Saved => {
  const p = pushes.findLast((x) => x.type === "saved");
  if (p?.type !== "saved") throw new Error("the phone saved nothing");
  return p.saved;
};
const has = (code: string) => () => saved().seats.some((c) => c.code === code && !!c.access);
const lacks = (code: string) => () => !saved().seats.some((c) => c.code === code);

async function settle(desks: Desk[], done: () => boolean, also: () => Promise<unknown> = async () => {}, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) {
    for (const d of desks) {
      await d.host.poll().catch(() => null);
      await letIn(d);
      await tellChannels(d);
    }
    await also();
    await phone({ op: "nudge" });
    await Bun.sleep(200);
  }
  return done();
}

const link = (desk: Desk, code: string): Channel => {
  const seat = desk.channels().find((c) => c.code === code)!;
  return new Channel(channelAccess(seat)!, relay, { name: seat.idName ?? seat.label, pk: seat.pk, sk: seat.sk });
};

async function refusing(path: string, answer: () => Response, run: () => Promise<unknown>, only?: string): Promise<{ refused: number }> {
  const real = globalThis.fetch;
  let refused = 0;
  const fake = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith(path) || (only && only !== (init?.method ?? "GET"))) return real(input, init);
    refused++;
    return answer();
  };
  globalThis.fetch = Object.assign(fake, { preconnect: real.preconnect });
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
  return { refused };
}

const putsBook = (call: string): boolean => call.startsWith("PUT ") && call.endsWith("/book");

async function watching(run: (calls: string[]) => Promise<void>, answered: (call: string) => void = () => {}): Promise<void> {
  const real = globalThis.fetch;
  const calls: string[] = [];
  const seen = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    const call = `${init?.method ?? "GET"} ${path}`;
    const res = await real(input, init);
    if (path.startsWith("/v1/account") || path.endsWith("/book")) {
      calls.push(call);
      answered(call);
    }
    return res;
  };
  globalThis.fetch = Object.assign(seen, { preconnect: real.preconnect });
  try {
    await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

async function phoneOnly(done: () => boolean, desk?: Desk): Promise<boolean> {
  for (let k = 0; k < 60 && !done(); k++) {
    if (desk) await letIn(desk);
    await phone({ op: "nudge" });
    await Bun.sleep(200);
  }
  return done();
}

const twoLists = (): boolean => {
  const p = pushes.findLast((x) => x.type === "twoLists");
  return p?.type === "twoLists" && p.on;
};

async function withPhone(links: readonly DeviceLink[], signer: Identity, name: string): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  const d = await withExchangeKey(await generateIdentity(name));
  return [...links, await nextLink(read.list, signer, { op: "add", device: d.pk, dxpk: d.xpk!, label: name, os: "iOS", as: "phone", approve: false, until: certUntil(Date.now()) })];
}

describe("a signed-in phone reads the device list at the relay itself", () => {
  test("a computer added while the phone was closed counts at the first check, with nothing said in a channel", async () => {
    const user = "itself";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const asleep = saved();
    await phone({ op: "start", saved: { relay, person: null, seats: [] } });
    const laptop = await laterDesk(desk, user);
    const second = await make(laptop, user, "second");
    await laptop.host.poll();
    pushes.length = 0;
    pushes.push({ type: "saved", saved: asleep });
    await phone({ op: "start", saved: asleep });
    expect(await phoneOnly(has(second), laptop)).toBe(true);
    expect(saved().device!.links).toEqual(laptop.links());
  });

  test("a removed phone hears it from the relay and signs out", async () => {
    const user = "gone";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    await desk.host.forget(saved().device!.key.pk);
    await desk.host.poll();
    const removed = () => pushes.some((p) => p.type === "removed" && p.by.length > 0);
    expect(await phoneOnly(removed)).toBe(true);
  });

  test("a request for the list that never ends is given up, and the next round brings the new channel", async () => {
    const user = "endless";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const laptop = await laterDesk(desk, user);
    const second = await make(laptop, user, "second");
    await laptop.host.poll();
    const real = globalThis.fetch;
    const limit = AbortSignal.timeout;
    const reached = Promise.withResolvers<void>();
    let asks = 0;
    const endless = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (!new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith("/book") || (init?.method ?? "GET") !== "GET" || ++asks > 1) return real(input, init);
      reached.resolve();
      return new Promise<Response>((_, fail) => init?.signal?.addEventListener("abort", () => fail(init.signal?.reason)));
    };
    globalThis.fetch = Object.assign(endless, { preconnect: real.preconnect });
    AbortSignal.timeout = (ms) => limit.call(AbortSignal, ms === 15_000 ? 1_000 : ms);
    try {
      await phone({ op: "nudge" });
      await reached.promise;
      await phone({ op: "nudge" });
      expect(asks).toBe(1);
      expect(lacks(second)()).toBe(true);
      expect(await phoneOnly(has(second), laptop)).toBe(true);
    } finally {
      globalThis.fetch = real;
      AbortSignal.timeout = limit;
    }
    expect(pushes.some((p) => p.type === "log" && p.line === "channel book: no answer within 15 seconds")).toBe(true);
  });

  const forked = async (user: string) => {
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const held = saved().device!.links;
    const signer = store.device!;
    const other = await withPhone(await withPhone(await withPhone(held.slice(0, 1), signer, "a"), signer, "b"), signer, "c");
    return { desk, first, held, other };
  };

  test("a list from the relay that isn't a continuation is said, never taken, and the note goes once the relay's list continues the phone's again", async () => {
    const { first, held, other } = await forked("two-relay");
    await refusing(
      "/book",
      () => Response.json({ slots: [], links: other }),
      () => phoneOnly(twoLists),
      "GET",
    );
    expect(twoLists()).toBe(true);
    expect(saved().device!.links).toEqual(held);
    expect(has(first)()).toBe(true);
    expect(pushes.some((p) => p.type === "removed")).toBe(false);
    expect(await phoneOnly(() => !twoLists())).toBe(true);
    expect(saved().device!.links).toEqual(held);
  });

  test("every start says that there is no second list, for an app that outlived its engine", async () => {
    const { first } = await forked("outlived");
    const asleep = saved();
    pushes.length = 0;
    await phone({ op: "start", saved: asleep });
    expect(pushes.filter((p) => p.type === "twoLists")).toEqual([{ type: "twoLists", on: false }]);
    pushes.push({ type: "saved", saved: asleep });
    expect(has(first)()).toBe(true);
  });

  test("a list that changes while a book is followed stops that round, so a removed computer's next channel isn't asked for", async () => {
    const user = "midway";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const laptop = await laterDesk(desk, user);
    const theirs = [await make(laptop, user, "one"), await make(laptop, user, "two")];
    const real = globalThis.fetch;
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let asked = 0;
    const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const res = await real(input, init);
      if (init?.method !== "POST" || !new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith("/requests")) return res;
      if (++asked > 1) return res;
      reached.resolve();
      await gate.promise;
      return res;
    };
    globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
    try {
      await laptop.host.poll();
      await phone({ op: "nudge" });
      await reached.promise;
      const gone = laptop.links().findLast((l) => l.op === "add")!;
      await desk.host.forget(gone.device);
      const cut = desk.links();
      await link(desk, first).send("", { kind: "event", ev: { op: "devices", links: cut } });
      const heard = Date.now() + 15_000;
      while (saved().device!.links.length !== cut.length && Date.now() < heard) await Bun.sleep(50);
      expect(saved().device!.links).toEqual(cut);
      gate.resolve();
      await Bun.sleep(1_000);
    } finally {
      gate.resolve();
      globalThis.fetch = real;
    }
    expect(asked).toBe(1);
    expect(theirs.filter((code) => !lacks(code)())).toHaveLength(1);
  });

  async function askHeld(user: string, meanwhile: (at: { desk: Desk; laptop: Desk; hear: (links: DeviceLink[]) => Promise<void> }) => Promise<void>) {
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const laptop = await laterDesk(desk, user);
    const late = await make(laptop, user, "late");
    const room = decodeJoinCode(late).roomId;
    const real = globalThis.fetch;
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const calls: { what: "info" | "ask"; pk?: string }[] = [];
    const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path === `/v1/rooms/${room}/requests` && init?.method === "POST") calls.push({ what: "ask", pk: JSON.parse(String(init.body)).pk });
      if (path !== `/v1/rooms/${room}/info`) return real(input, init);
      calls.push({ what: "info" });
      const res = await real(input, init);
      reached.resolve();
      await gate.promise;
      return res;
    };
    const hear = async (links: DeviceLink[]) => {
      await link(desk, first).send("", { kind: "event", ev: { op: "devices", links } });
      const until = Date.now() + 15_000;
      while (saved().device!.links.length !== links.length && Date.now() < until) await Bun.sleep(50);
      expect(saved().device!.links).toEqual(links);
    };
    await laptop.host.poll();
    globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
    try {
      await phone({ op: "nudge" });
      await reached.promise;
      expect(calls).toEqual([{ what: "info" }]);
      globalThis.fetch = real;
      await meanwhile({ desk, laptop, hear });
      globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
      gate.resolve();
      await Bun.sleep(1_500);
    } finally {
      gate.resolve();
      globalThis.fetch = real;
    }
    return { late, calls };
  }

  test("a sign-out while a join is being prepared stops it before it is sent", async () => {
    const { calls } = await askHeld("unsent", async () => {
      await phone({ op: "signOut", relay });
      pushes.length = 0;
    });
    expect(calls).toEqual([{ what: "info" }]);
    expect(pushes.filter((p) => p.type === "saved")).toEqual([]);
  });

  test("a computer removed while a join to its channel is being prepared stops it before it is sent", async () => {
    const { calls, late } = await askHeld("withdrawn", async ({ desk, laptop, hear }) => {
      await desk.host.forget(laptop.links().findLast((l) => l.op === "add")!.device);
      await hear(desk.links());
    });
    expect(calls.filter((c) => c.what === "ask")).toEqual([]);
    expect(lacks(late)()).toBe(true);
  });

  async function finishHeld(desk: Desk, user: string, code: string, meanwhile: () => Promise<void>): Promise<string[]> {
    const room = decodeJoinCode(code).roomId;
    const real = globalThis.fetch;
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path === `/v1/rooms/${room}/requests` && init?.method === "POST") calls.push("ask");
      if (path !== `/v1/rooms/${room}/info`) return real(input, init);
      calls.push("info");
      const res = await real(input, init);
      reached.resolve();
      await gate.promise;
      return res;
    };
    try {
      await signInPhone(desk, user, async () => {
        globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
        const finished = finish();
        await reached.promise;
        await meanwhile();
        gate.resolve();
        await finished;
        await Bun.sleep(1_500);
      });
    } finally {
      gate.resolve();
      globalThis.fetch = real;
    }
    return calls;
  }

  test("a sign-out while the sign-in still asks for its channels sends no join", async () => {
    const desk = await personDesk("changed-mind");
    const calls = await finishHeld(desk, "changed-mind", await make(desk, "changed-mind", "first"), async () => {
      await phone({ op: "signOut", relay });
    });
    expect(calls).toEqual(["info"]);
  });

  test("a list that changes while the sign-in still asks for its channels leaves them to the book", async () => {
    const desk = await personDesk("grown");
    const first = await make(desk, "grown", "first");
    const calls = await finishHeld(desk, "grown", first, async () => {
      const held = saved().device!.links.length;
      await laterDesk(desk, "grown");
      expect(await phoneOnly(() => saved().device!.links.length > held)).toBe(true);
    });
    expect(calls.slice(0, 3)).toEqual(["info", "info", "ask"]);
    expect(calls.filter((c) => c === "ask")).toHaveLength(1);
    expect(await settle([desk], has(first))).toBe(true);
  });

  test("a join stopped by a newer list that still has the channel is sent in the next round, with the same key", async () => {
    let key: string | undefined;
    const { calls, late } = await askHeld("resumed", async ({ desk, hear }) => {
      const sent = saved().joins!.find((j) => j.kind === "sent")!;
      key = sent.kind === "sent" ? sent.key.pk : undefined;
      await laterDesk(desk, "resumed");
      await hear(desk.links());
    });
    const ask = calls.findIndex((c) => c.what === "ask");
    expect(calls.slice(0, ask + 1)).toEqual([{ what: "info" }, { what: "info" }, { what: "ask", pk: key! }]);
    expect(calls.filter((c) => c.what === "ask")).toHaveLength(1);
    expect(saved().seats.find((s) => s.code === late)?.pk).toBe(key!);
  });

  test.each([
    { answer: "is gone", user: "outward", reply: () => Response.json({ error: "no such channel", tag: "ChannelGone" }, { status: 404 }) },
    { answer: "has no computer of yours left", user: "onward", reply: () => Response.json({ members: [] }) },
  ])("a sign-out while a hidden channel is checked saves and sends nothing afterwards, when it $answer", async ({ user, reply }) => {
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    const second = await make(desk, user, "second");
    await signInPhone(desk, user);
    expect(await settle([desk], () => has(first)() && has(second)())).toBe(true);
    const real = globalThis.fetch;
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (signedOut) calls.push(`${init?.method ?? "GET"} ${path}`);
      if (!path.includes(room) || !path.endsWith("/members") || (init?.method ?? "GET") !== "GET") return real(input, init);
      reached.resolve();
      await gate.promise;
      return reply();
    };
    let signedOut = false;
    const hidden = saved().seats.find((s) => s.code === second)!;
    const room = decodeJoinCode(second).roomId;
    const asleep: Saved = { ...saved(), seats: saved().seats.filter((s) => s.code !== second), hidden: [{ at: Date.now(), seat: hidden }] };
    pushes.push({ type: "saved", saved: asleep });
    globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
    try {
      await phone({ op: "start", saved: asleep });
      await reached.promise;
      signedOut = true;
      await phone({ op: "signOut", relay });
      pushes.length = 0;
      gate.resolve();
      await Bun.sleep(1_000);
    } finally {
      gate.resolve();
      globalThis.fetch = real;
    }
    expect(pushes.filter((p) => p.type === "saved")).toEqual([]);
    expect(calls.filter((c) => c.startsWith("DELETE ") && c.endsWith("/members/me"))).toEqual([]);
  });

  test("a list from a channel that isn't a continuation is ignored without a word", async () => {
    const { desk, first, held, other } = await forked("two-channel");
    await link(desk, first).send("", { kind: "event", ev: { op: "devices", links: other } });
    const second = await withPhone(held, store.device!, "real");
    await link(desk, first).send("", { kind: "event", ev: { op: "devices", links: second } });
    expect(await phoneOnly(() => saved().device!.links.length === second.length)).toBe(true);
    expect(saved().device!.links).toEqual(second);
    expect(pushes.some((p) => (p.type === "twoLists" && p.on) || p.type === "removed")).toBe(false);
  });

  test("an older relay that sends no list changes nothing", async () => {
    const user = "older";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const held = saved().device!.links;
    const complained = () => pushes.filter((p) => p.type === "log" && p.line.includes("returned 403 for the channel book")).length;
    const answered = async (answer: () => Response, until: () => boolean) =>
      refusing(
        "/book",
        answer,
        async () => {
          expect(await phoneOnly(until)).toBe(true);
        },
        "GET",
      );
    let plain = 0;
    const { refused } = await answered(
      () => (plain++, Response.json({ slots: [] })),
      () => plain > 0,
    );
    expect(refused).toBeGreaterThan(0);
    await answered(
      () => Response.json({ error: "x" }, { status: 403 }),
      () => complained() > 0,
    );
    expect(twoLists()).toBe(false);
    const second = await make(desk, user, "second");
    await desk.host.poll();
    expect(await phoneOnly(has(second), desk)).toBe(true);
    expect(saved().device!.links).toEqual(held);
  });

  test("a join that failed is asked again at the next check", async () => {
    const user = "again";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const second = await make(desk, user, "second");
    await desk.host.poll();
    const failed = () => pushes.some((p) => p.type === "log" && p.line.startsWith("couldn't ask to join second"));
    const { refused } = await refusing(
      "/requests",
      () => Response.json({ error: "away" }, { status: 503 }),
      () => phoneOnly(failed),
      "POST",
    );
    expect(refused).toBeGreaterThan(0);
    expect(failed()).toBe(true);
    expect(await phoneOnly(has(second), desk)).toBe(true);
  });

  test("a join whose answer got lost is asked again as the same request, also after a restart", async () => {
    const user = "same";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const losing = async (code: string, run: () => Promise<unknown>) => {
      const real = globalThis.fetch;
      let sent = 0;
      const lossy = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const res = await real(input, init);
        if (sent || init?.method !== "POST" || !new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith("/requests")) return res;
        expect(res.ok).toBe(true);
        sent++;
        throw new TypeError("connection lost");
      };
      globalThis.fetch = Object.assign(lossy, { preconnect: real.preconnect });
      try {
        expect(await phoneOnly(() => sent > 0)).toBe(true);
      } finally {
        globalThis.fetch = real;
      }
      expect(sent).toBe(1);
      expect(lacks(code)()).toBe(true);
      await run();
    };
    const asking = async (code: string) => (await link(desk, code).requests()).length;

    const second = await make(desk, user, "second");
    await desk.host.share();
    await losing(second, async () => {
      expect(await asking(second)).toBe(1);
      await phone({ op: "start", saved: saved() });
      expect(await phoneOnly(() => !lacks(second)())).toBe(true);
      expect(await asking(second)).toBe(1);
      expect(await phoneOnly(has(second), desk)).toBe(true);
    });

    const third = await make(desk, user, "third");
    await desk.host.share();
    await losing(third, async () => {
      await letIn(desk);
      expect(await phoneOnly(() => !lacks(third)())).toBe(true);
      expect(await asking(third)).toBe(1);
      expect(await phoneOnly(has(third), desk)).toBe(true);
      expect(await asking(third)).toBe(0);
    });
    expect(saved().joins ?? []).toEqual([]);
  });

  test("an answer for the session before counts for nothing in the one after, which reads for itself", async () => {
    const { first, held, other } = await forked("sessions");
    const real = globalThis.fetch;
    const reached = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let books = 0;
    const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if ((init?.method ?? "GET") !== "GET" || !String(input).endsWith("/book")) return real(input, init);
      if (++books > 1) return real(input, init);
      reached.resolve();
      await gate.promise;
      return Response.json({ slots: [], links: other });
    };
    globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
    try {
      await Bun.sleep(500);
      await phone({ op: "nudge" });
      await reached.promise;
      await phone({ op: "start", saved: saved() });
      await Bun.sleep(500);
      expect(books).toBe(2);
      gate.resolve();
      await Bun.sleep(500);
    } finally {
      globalThis.fetch = real;
    }
    expect(twoLists()).toBe(false);
    expect(saved().device!.links).toEqual(held);
    expect(has(first)()).toBe(true);
  });

  test("a join that the owner or the relay refused isn't asked again", async () => {
    const user = "refused";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const checkAgain = async () => {
      for (let k = 0; k < 3; k++) {
        await phone({ op: "nudge" });
        await Bun.sleep(300);
      }
    };

    const second = await make(desk, user, "second");
    await desk.host.poll();
    const request = () => saved().seats.find((c) => c.code === second)?.requestId;
    expect(await phoneOnly(() => !!request())).toBe(true);
    await phone({ op: "start", saved: saved() });
    await link(desk, second).deny(request()!);
    expect(await phoneOnly(lacks(second))).toBe(true);
    await checkAgain();
    expect(lacks(second)()).toBe(true);
    await phone({ op: "start", saved: saved() });
    await checkAgain();
    expect(lacks(second)()).toBe(true);

    await make(desk, user, "third");
    await desk.host.poll();
    const failed = () => pushes.filter((p) => p.type === "log" && p.line.startsWith("couldn't ask to join third")).length;
    await refusing(
      "/requests",
      () => Response.json({ error: "no" }, { status: 403 }),
      async () => {
        await phoneOnly(() => failed() > 0);
        await checkAgain();
      },
      "POST",
    );
    expect(failed()).toBe(1);
  });

  test("a phone checks every 25 seconds while its app is in front, and rests in the background and after every start until it's told", async () => {
    const user = "clock";
    const desk = await personDesk(user);
    await make(desk, user, "first");
    const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
    const running = new Map<unknown, () => void>();
    const set = ((f: () => void, ms?: number) => {
      const id = real.set(f, ms);
      if (ms === 25_000) running.set(id, f);
      return id;
    }) as typeof setInterval;
    globalThis.setInterval = set;
    globalThis.clearInterval = ((id: Parameters<typeof clearInterval>[0]) => {
      running.delete(id);
      real.clear(id);
    }) as typeof clearInterval;
    try {
      await signInPhone(desk, user);
      expect(running.size).toBe(0);
      await phone({ op: "nudge" });
      expect(running.size).toBe(0);
      await phone({ op: "front", on: true });
      await phone({ op: "front", on: true });
      expect(running.size).toBe(1);
      await Bun.sleep(500);
      await watching(async (calls) => {
        for (const check of running.values()) check();
        await Bun.sleep(500);
        expect(calls.filter((c) => c.startsWith("GET ") && c.endsWith("/book"))).toHaveLength(1);
      });
      await phone({ op: "front", on: false });
      expect(running.size).toBe(0);
      await phone({ op: "front", on: true });
      expect(running.size).toBe(1);
      await phone({ op: "start", saved: saved() });
      expect(running.size).toBe(0);
    } finally {
      globalThis.setInterval = real.set;
      globalThis.clearInterval = real.clear;
    }
  });
});

describe("a signed-in phone follows the desktop's channels", () => {
  test("a channel of your own that you leave on one computer stays yours, and the phone stays in it", async () => {
    const user = "owned";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const seat = saved().seats.find((s) => s.code === first)!;
    const members = async () => (await desk.ring.call(first, "members")).filter((m) => m.active).map((m) => m.pk);

    const laptop = await laterDesk(desk, user);
    await laptop.ring.requestJoin(first, "jow");
    await make(laptop, user, "second");
    const inside = () => laptop.channels().some((c) => c.code === first && !!c.access);
    const joining = async () => void (inside() || (await laptop.ring.joinStatus(first).catch(() => null)));
    expect(await settle([desk, laptop], inside, joining)).toBe(true);
    expect(await members()).toHaveLength(3);

    await link(laptop, first).leave();
    await laptop.ring.forget(first);
    const checked = () => !!saved().hidden?.some((h) => h.seat.code === first) || !saved().seats.some((s) => s.pk === seat.pk);
    expect(await settle([desk, laptop], checked)).toBe(true);
    await settle([desk, laptop], () => false, undefined, 2_000);
    expect(await members()).toContain(seat.pk);
    expect(await members()).toHaveLength(2);
  });

  test("a channel left on the desktop goes from the phone", async () => {
    const desk = await personDesk("left");
    const mine = await make(desk, "left", "mine");
    const maya = await setupChannel(relay, { ownerName: "maya", personName: "Maya", human: "dev:maya" });
    const seat = await joinPerson(maya, "jow", desk.key);
    mutate((s) => s.channels.push({ label: "mayas", code: maya.code, idName: "jow", pk: seat.id.pk, sk: seat.id.sk, roomId: maya.roomId, access: seat.ch.access }));
    await signInPhone(desk, "left");
    const owner = () => maya.ownerCh.autoApprove(maya.person.pk, [], []).catch(() => []);
    expect(await settle([desk], () => has(mine)() && has(maya.code)(), owner)).toBe(true);
    const left = () => pushes.some((p) => p.type === "left" && p.code === maya.code);
    expect(left()).toBe(false);
    await link(desk, maya.code).leave();
    await desk.ring.forget(maya.code);
    expect(await settle([desk], lacks(maya.code))).toBe(true);
    expect(await settle([desk], left)).toBe(true);
    expect(pushes.some((p) => p.type === "left" && p.code === mine)).toBe(false);
  });

  test("a channel that is only hidden on the phone doesn't count as left", async () => {
    const desk = await personDesk("tucked");
    const maya = await setupChannel(relay, { ownerName: "maya", personName: "Maya", human: "dev:maya" });
    const mine = await joinPerson(maya, "jow", desk.key);
    const second = maya.code;
    mutate((s) => s.channels.push({ label: "mayas", code: second, idName: "jow", pk: mine.id.pk, sk: mine.id.sk, roomId: maya.roomId, access: mine.ch.access }));
    await signInPhone(desk, "tucked");
    const owner = () => maya.ownerCh.autoApprove(maya.person.pk, [], []).catch(() => []);
    expect(await settle([desk], has(second), owner)).toBe(true);
    const seat = saved().seats.find((s) => s.code === second)!;
    const asleep: Saved = { ...saved(), seats: saved().seats.filter((s) => s.code !== second), hidden: [{ at: Date.now() + 60_000, seat }] };
    const room = decodeJoinCode(second).roomId;
    const real = globalThis.fetch;
    let checks = 0;
    const counted = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path.includes(room) && path.endsWith("/members")) checks += 1;
      return real(input, init);
    };
    pushes.length = 0;
    pushes.push({ type: "saved", saved: asleep });
    globalThis.fetch = Object.assign(counted, { preconnect: real.preconnect });
    try {
      await phone({ op: "start", saved: asleep });
      const until = Date.now() + 10_000;
      while (checks < 2 && Date.now() < until) {
        await phone({ op: "nudge" });
        await Bun.sleep(100);
      }
    } finally {
      globalThis.fetch = real;
    }
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(saved().hidden?.map((h) => h.seat.code)).toEqual([second]);
    expect(pushes.filter((p) => p.type === "left")).toEqual([]);
  });

  test("a desktop added while the phone was closed counts on the phone, however much was said meanwhile", async () => {
    const user = "busy";
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const asleep = saved();
    await phone({ op: "start", saved: { relay, person: null, seats: [] } });
    const laptop = await laterDesk(desk, user);
    await tellChannels(desk);
    await Promise.all(Array.from({ length: 450 }, (_, i) => desk.ring.call(first, "send", `line ${i}`, { kind: "msg" })));
    const second = await make(laptop, user, "second");
    await laptop.host.poll();
    pushes.length = 0;
    pushes.push({ type: "saved", saved: asleep });
    await phone({ op: "start", saved: asleep });
    expect(await settle([desk, laptop], has(second))).toBe(true);
  });

  test("a new computer sends its channels even when the one that approved it closed right after", async () => {
    const user = "handover";
    const desk = await personDesk(user);
    await make(desk, user, "first");
    await desk.host.poll();
    const laptop = await laterDesk(desk, user);
    await signInPhone(laptop, user);
    const second = await make(laptop, user, "second");
    await laptop.host.poll();
    expect((await laptop.host.news())?.unsent).toBeUndefined();
    expect(await settle([laptop], has(second))).toBe(true);
  });

  test("a renewed computer the relay still holds as expired sends nothing over its earlier list, so a channel left elsewhere stays left", async () => {
    const user = "renewed";
    const desk = await personDesk(user);
    const stays = await make(desk, user, "stays");
    const shared = await make(desk, user, "shared");
    await signInPhone(desk, user);
    const laptop = await laterDesk(desk, user);
    laptop.channels().push(desk.channels().find((c) => c.code === shared)!);
    await desk.host.poll();
    await laptop.host.poll();
    expect(await settle([desk], () => has(stays)() && has(shared)())).toBe(true);
    await desk.ring.forget(shared);
    expect(await settle([desk], lacks(shared))).toBe(true);
    const slots = async () => (await bookClient(relay, store.device!, desk.person()).slots())!.map((s) => [s.device, s.at]);
    const before = await slots();
    await desk.host.renew((await laptop.host.list())!.find((d) => d.thisOne)!.id);
    const back = laptop.restarted();
    const expired = () => Response.json({ error: "only the person's own devices read their channel book" }, { status: 403 });
    const { refused } = await refusing("/book", expired, () => back.share(), "GET");
    expect(refused).toBe(1);
    expect((await back.news())?.unsent).toBe("relay");
    expect(await slots()).toEqual(before);
    for (let i = 0; i < 5; i++) await phone({ op: "nudge" });
    expect(lacks(shared)()).toBe(true);
    await desk.host.poll();
    await back.share();
    expect((await back.news())?.unsent).toBeUndefined();
    await phone({ op: "nudge" });
    await Bun.sleep(300);
    expect(lacks(shared)()).toBe(true);
  });

  test("a channel made or deleted is sent at once, with no round of the window's own", async () => {
    const desk = await personDesk("once");
    const first = await make(desk, "once", "first");
    await signInPhone(desk, "once");
    const stop = onChannelList(() => void desk.host.share());
    const only = async (done: () => boolean) => {
      for (let k = 0; k < 100 && !done(); k++) {
        await letIn(desk);
        await phone({ op: "nudge" });
        await Bun.sleep(200);
      }
      return done();
    };
    const second = await make(desk, "once", "second");
    expect(await only(has(second))).toBe(true);
    await link(desk, second).close();
    await desk.ring.forget(second);
    expect(await only(lacks(second))).toBe(true);
    await link(desk, first).close();
    await desk.ring.forget(first);
    expect(await only(lacks(first))).toBe(true);
    stop();
  });

  test("the desktop says so when the relay doesn't take its list, and stops once it does", async () => {
    const desk = await personDesk("silent");
    const first = await make(desk, "silent", "first");
    await signInPhone(desk, "silent");
    expect(await settle([desk], has(first))).toBe(true);
    expect((await desk.host.news())?.unsent).toBeUndefined();
    await make(desk, "silent", "second");
    const { refused } = await refusing(
      "/book",
      () => Response.json({ error: "away" }, { status: 503 }),
      () => desk.host.poll(),
    );
    expect(refused).toBeGreaterThan(0);
    expect((await desk.host.news())?.unsent).toBe("relay");
    await desk.host.share();
    expect((await desk.host.news())?.unsent).toBeUndefined();
    const again = storeDeviceHost();
    const unread = await refusing(
      "/book",
      () => Response.json({ error: "away" }, { status: 503 }),
      () => again.share(),
    );
    expect(unread.refused).toBe(1);
    expect((await again.news())?.unsent).toBe("relay");
  });

  test("the desktop says so when it isn't signed in", async () => {
    const desk = await personDesk("out");
    await make(desk, "out", "first");
    await signInPhone(desk, "out");
    mutate((s) => (s.signin = undefined));
    const again = storeDeviceHost();
    await again.poll();
    expect((await again.news())?.unsent).toBe("signed-out");
    mutate((s) => (s.relayUrl = "http://127.0.0.1:9"));
    const offline = storeDeviceHost();
    await offline.poll();
    expect((await offline.news())?.unsent).toBe("relay");
  });

  test("signing out in the running app stops the list, and signing in again sends what was missed", async () => {
    await watching(async (calls) => {
      const desk = await personDesk("pause");
      const first = await make(desk, "pause", "first");
      await signInPhone(desk, "pause");
      expect(await settle([desk], has(first))).toBe(true);
      const second = await make(desk, "pause", "second");
      mutate((s) => (s.signin = undefined));
      calls.length = 0;
      await desk.host.share();
      await desk.host.poll();
      expect(calls).toEqual([]);
      expect((await desk.host.news())?.unsent).toBe("signed-out");
      expect(lacks(second)()).toBe(true);
      mutate((s) => (s.signin = { access: "dev:pause" }));
      await desk.host.share();
      expect(calls.some(putsBook)).toBe(true);
      expect((await desk.host.news())?.unsent).toBeUndefined();
      expect(await settle([desk], has(second))).toBe(true);
    });
  });

  test("a list on its way when you sign out isn't sent", async () => {
    let signOut = false;
    const answered = (call: string) => {
      if (signOut && call === "GET /v1/account") mutate((s) => (s.signin = undefined));
    };
    await watching(async (calls) => {
      const desk = await personDesk("queued");
      await make(desk, "queued", "first");
      await signInPhone(desk, "queued");
      await desk.host.poll();
      await make(desk, "queued", "second");
      calls.length = 0;
      signOut = true;
      await desk.host.share();
      expect(calls).toEqual(["GET /v1/account"]);
      expect((await desk.host.news())?.unsent).toBe("signed-out");
    }, answered);
  });
});

const DAY = 86_400_000;
const TAKEN = "this sign-in already belongs to another Channels person key";

const start = async (host: DeviceHost) => (await host.news())?.start ?? null;
const waitingStart = async (host: DeviceHost) => {
  const s = await start(host);
  if (!s || !("id" in s)) throw new Error(`no start-over: ${JSON.stringify(s)}`);
  return s;
};
const restarted = (desk: Desk): Desk => {
  const file = structuredClone(store);
  openStore({ where: () => "/nowhere", load: () => ({ ok: true, file, resave: false }), save: () => {} });
  return { ...desk, host: storeDeviceHost() };
};

async function reinstalled(user: string): Promise<{ first: Desk; second: Desk; before: typeof store; laptop: Desk }> {
  const first = await personDesk(user);
  await make(first, user, "old");
  await first.host.poll();
  const second = await laterDesk(first, user);
  await second.host.poll();
  const before = structuredClone(store);
  return { first, second, before, laptop: await personDesk(user) };
}

async function personDeskKeeping(user: string, laptop: Desk): Promise<Desk> {
  const file = structuredClone(store);
  const earlier = await personDesk(user);
  await make(earlier, user, "old");
  await earlier.host.poll();
  openStore({ where: () => "/nowhere", load: () => ({ ok: true, file, resave: false }), save: () => {} });
  return { ...laptop, host: storeDeviceHost() };
}

function takingRenewed(real: typeof fetch, started: (status: number) => void = () => {}): typeof fetch {
  const renewed = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(init?.headers);
    const token = headers.get("x-human-token");
    if (token) headers.set("x-human-token", token.replace(/-again$/, ""));
    const res = await real(input, { ...init, headers });
    if (init?.method === "POST" && String(input).endsWith("/v1/account/fresh")) started(res.status);
    return res;
  };
  return Object.assign(renewed, { preconnect: real.preconnect });
}

async function holdingLook(run: () => Promise<unknown>): Promise<{ release: () => void; done: Promise<unknown> }> {
  const real = globalThis.fetch;
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await real(input, init);
    if (held || (init?.method ?? "GET") !== "GET" || !String(input).endsWith("/v1/account/fresh")) return res;
    held = true;
    reached.resolve();
    await gate.promise;
    return res;
  };
  globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
  const done = run();
  await reached.promise;
  globalThis.fetch = real;
  return { release: gate.resolve, done };
}

async function losingStart(run: () => Promise<void>): Promise<string | null> {
  const real = globalThis.fetch;
  const lossy = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await real(input, init);
    if (init?.method === "POST" && String(input).endsWith("/v1/account/fresh")) throw new Error("connection lost");
    return res;
  };
  globalThis.fetch = Object.assign(lossy, { preconnect: real.preconnect });
  try {
    await run();
    return null;
  } catch (err) {
    return String(err);
  } finally {
    globalThis.fetch = real;
  }
}

describe("a computer whose sign-in belongs to an earlier key", () => {
  afterEach(() => void setSystemTime());

  test("starts over: a restart in the wait, then the phone signs in and follows every channel", async () => {
    const user = "over";
    const { laptop } = await reinstalled(user);
    const one = await make(laptop, user, "made before");
    await expect(laptop.host.poll()).rejects.toThrow(TAKEN);
    await laptop.host.poll().catch(() => null);
    expect(await start(laptop.host)).toEqual({ kind: "blocked", can: true, cancelled: false });

    const at = Date.now();
    await Promise.all([laptop.host.startOver(), laptop.host.startOver()]);
    const asked = await waitingStart(laptop.host);
    expect(asked).toMatchObject({ kind: "waiting", mine: true });
    expect(asked.ends - asked.at).toBe(7 * DAY);
    const during = await make(laptop, user, "made in the wait");

    setSystemTime(at + 3 * DAY);
    const back = restarted(laptop);
    expect(await back.host.poll().catch((e: Error) => e.message)).toBe(TAKEN);
    expect(await start(back.host)).toEqual(asked);
    await back.host.startOver();
    expect(await start(back.host)).toEqual(asked);

    setSystemTime(asked.ends - 60_000);
    expect(await back.host.poll().catch((e: Error) => e.message)).toBe(TAKEN);
    setSystemTime(asked.ends + 60_000);
    await back.host.poll();
    expect(await start(back.host)).toBeNull();
    expect(back.channels().map((c) => c.code)).toEqual([one, during]);

    await signInPhone(back, user);
    expect(await settle([back], () => has(one)() && has(during)())).toBe(true);
    const after = await make(back, user, "made after");
    await link(back, one).close();
    await back.ring.forget(one);
    expect(await settle([back], () => has(after)() && lacks(one)())).toBe(true);
  });

  test("a device of the earlier key shows who asked, and can cancel", async () => {
    const { second, laptop } = await reinstalled("guarded");
    await make(laptop, "guarded", "fresh");
    await laptop.host.poll().catch(() => null);
    await laptop.host.startOver();
    setSystemTime(Date.now() + 10 * 60_000);
    await second.host.poll();
    const seen = await waitingStart(second.host);
    expect(seen).toMatchObject({ kind: "asked", can: true });
    await second.host.cancelStartOver(seen.id);
    expect(await start(second.host)).toBeNull();
    setSystemTime(Date.now() + 10 * 60_000);
    await laptop.host.poll().catch(() => null);
    expect(await start(laptop.host)).toEqual({ kind: "blocked", can: true, cancelled: true });
    await expect(laptop.host.startOver()).rejects.toThrow("try again tomorrow");
    setSystemTime(Date.now() + 8 * DAY);
    expect(await laptop.host.poll().catch((e: Error) => e.message)).toBe(TAKEN);
    await second.host.poll();
  });

  test("the computer that holds the earlier person key shows it and can cancel too, even after its own place ran out", async () => {
    const { before, laptop } = await reinstalled("keeper");
    await make(laptop, "keeper", "fresh");
    await laptop.host.poll().catch(() => null);
    const T = Date.now();
    setSystemTime(T + 400 * DAY);
    await laptop.host.startOver();
    openStore({ where: () => "/nowhere", load: () => ({ ok: true, file: before, resave: false }), save: () => {} });
    const old = storeDeviceHost();
    await old.poll();
    const seen = await waitingStart(old);
    expect(seen.kind).toBe("asked");
    await old.cancelStartOver(seen.id);
    expect(await start(old)).toBeNull();
  });

  test("the computer that asked can cancel, and asks again a day later", async () => {
    const { laptop } = await reinstalled("mind");
    await make(laptop, "mind", "fresh");
    await laptop.host.poll().catch(() => null);
    await laptop.host.startOver();
    await laptop.host.cancelStartOver((await waitingStart(laptop.host)).id);
    expect(await start(laptop.host)).toEqual({ kind: "blocked", can: true, cancelled: false });
    setSystemTime(Date.now() + DAY + 60_000);
    await laptop.host.startOver();
    expect(await start(laptop.host)).toMatchObject({ kind: "waiting", mine: true });
  });

  test("an answer lost on the way still counts as this computer's start-over", async () => {
    const { laptop } = await reinstalled("lost");
    await make(laptop, "lost", "fresh");
    await laptop.host.poll().catch(() => null);
    expect(await losingStart(() => laptop.host.startOver())).toContain("connection lost");
    const back = restarted(laptop);
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toMatchObject({ kind: "waiting", mine: true });
  });

  test("another GitHub account works during the wait, and the first one joins the same list afterwards", async () => {
    const user = "both";
    const { laptop } = await reinstalled(user);
    const one = await make(laptop, user, "fresh");
    await laptop.host.poll().catch(() => null);
    await laptop.host.startOver();
    const { ends } = await waitingStart(laptop.host);
    mutate((s) => (s.signin = { access: "dev:both2" }));
    await signInPhone(laptop, "both2");
    expect(await settle([laptop], has(one))).toBe(true);
    expect(await start(laptop.host)).toBeNull();
    const list = structuredClone(laptop.links());
    setSystemTime(ends + 60_000);
    mutate((s) => (s.signin = { access: `dev:${user}` }));
    await laptop.host.poll();
    expect(laptop.links().slice(0, list.length)).toEqual(list);
  });

  test("a start-over waiting on one account keeps a second one from starting on another, and both end up with one list", async () => {
    const { laptop } = await reinstalled("first");
    const second = await personDeskKeeping("second", laptop);
    await make(second, "first", "fresh");
    await second.host.poll().catch(() => null);
    await second.host.startOver();
    const asked = await waitingStart(second.host);

    mutate((s) => (s.signin = { access: "dev:second" }));
    await second.host.poll().catch(() => null);
    expect(await start(second.host)).toEqual({ kind: "elsewhere", login: "first" });
    await expect(second.host.startOver()).rejects.toThrow("already asked to start over with first");
    const back = restarted(second);
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual({ kind: "elsewhere", login: "first" });

    mutate((s) => (s.signin = { access: "dev:first" }));
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual(asked);
    await back.host.cancelStartOver(asked.id);

    mutate((s) => (s.signin = { access: "dev:second" }));
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual({ kind: "blocked", can: true, cancelled: false });
    await back.host.startOver();
    const { ends } = await waitingStart(back.host);
    setSystemTime(ends + 60_000);
    await back.host.poll();
    expect(await start(back.host)).toBeNull();
  });

  test("a start whose answer was lost, or that another computer cancelled, counts for its own account only", async () => {
    const { second: guard, laptop } = await reinstalled("third");
    const desk = await personDeskKeeping("fourth", laptop);
    await make(desk, "third", "fresh");
    await desk.host.poll().catch(() => null);
    expect(await losingStart(() => desk.host.startOver())).toContain("connection lost");
    mutate((s) => (s.signin = { access: "dev:fourth" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "elsewhere", login: "third" });

    setSystemTime(Date.now() + 10 * 60_000);
    await guard.host.poll();
    await guard.host.cancelStartOver((await waitingStart(guard.host)).id);
    mutate((s) => (s.signin = { access: "dev:third" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toMatchObject({ kind: "blocked", can: true });
    mutate((s) => (s.signin = { access: "dev:fourth" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "blocked", can: true, cancelled: false });
  });

  test("a start-over that another computer's took the place of is over, so another account can start", async () => {
    const { second: guard, laptop } = await reinstalled("fifth");
    const desk = await personDeskKeeping("sixth", laptop);
    await make(desk, "fifth", "fresh");
    await desk.host.poll().catch(() => null);
    await desk.host.startOver();
    const mine = await waitingStart(desk.host);
    const file = structuredClone(store);
    setSystemTime(Date.now() + DAY + 60_000);
    await guard.host.poll();
    await guard.host.cancelStartOver(mine.id);
    const other = await personDesk("fifth");
    await make(other, "fifth", "elsewhere");
    await other.host.poll().catch(() => null);
    await other.host.startOver();
    openStore({ where: () => "/nowhere", load: () => ({ ok: true, file, resave: false }), save: () => {} });
    const back = { ...desk, host: storeDeviceHost() };
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toMatchObject({ kind: "waiting", mine: false });
    mutate((s) => (s.signin = { access: "dev:sixth" }));
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual({ kind: "blocked", can: true, cancelled: false });
  });

  test("cancelled from an earlier computer while this one was off past the end: it gets a way out", async () => {
    const { second: guard, laptop } = await reinstalled("away");
    await make(laptop, "away", "fresh");
    await laptop.host.poll().catch(() => null);
    await laptop.host.startOver();
    const { id, ends } = await waitingStart(laptop.host);
    setSystemTime(Date.now() + 2 * DAY);
    await guard.host.cancelStartOver(id);
    setSystemTime(ends + DAY);
    const back = restarted(laptop);
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual({ kind: "blocked", can: true, cancelled: true });
    await back.host.startOver();
    expect(await start(back.host)).toMatchObject({ kind: "waiting", mine: true });
  });

  test("the relay going away right after the start doesn't look like a cancel, and a start that never got there can be made again", async () => {
    const { laptop } = await reinstalled("gap");
    await make(laptop, "gap", "fresh");
    await laptop.host.poll().catch(() => null);
    const away = () => {
      throw new Error("away");
    };
    await refusing("/v1/account/fresh", away, () => laptop.host.startOver().catch(() => null));
    await laptop.host.poll().catch(() => null);
    expect(await start(laptop.host)).toEqual({ kind: "blocked", can: true, cancelled: false });
    const real = globalThis.fetch;
    let posted = false;
    const gone = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (posted) throw new Error("away");
      const res = await real(input, init);
      posted = init?.method === "POST";
      return res;
    };
    globalThis.fetch = Object.assign(gone, { preconnect: real.preconnect });
    await laptop.host.startOver();
    globalThis.fetch = real;
    expect(posted).toBe(true);
    expect(await start(laptop.host)).toMatchObject({ kind: "waiting", mine: true });
    await laptop.host.poll().catch(() => null);
    expect(await start(laptop.host)).toMatchObject({ kind: "waiting", mine: true });
  });

  test("two computers that start at once: one wins, and the other sees that at once and is free to go", async () => {
    const { laptop } = await reinstalled("race");
    await make(laptop, "race", "fresh");
    await laptop.host.poll().catch(() => null);
    const rival = await withExchangeKey(await generateIdentity("rival"));
    const key = await withExchangeKey(await generateIdentity("rival key"));
    const real = globalThis.fetch;
    let done = false;
    const raced = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (!done && init?.method === "POST" && String(input).endsWith("/v1/account/fresh")) {
        done = true;
        const link = await rootLink(key, { pk: rival.pk, xpk: rival.xpk!, label: "rival", os: "Linux", as: "desktop" });
        await accountClient(relay, async () => "dev:race", rival).startFresh(link);
      }
      return real(input, init);
    };
    globalThis.fetch = Object.assign(raced, { preconnect: real.preconnect });
    await expect(laptop.host.startOver()).rejects.toThrow("already waiting");
    globalThis.fetch = real;
    expect(await start(laptop.host)).toMatchObject({ kind: "waiting", mine: false, label: "rival" });
    expect(store.startedOver?.over).toBe(true);
  });

  test("a computer whose place among the devices ran out shows the notice without a cancel that would fail", async () => {
    const { second, laptop } = await reinstalled("lapsed");
    await make(laptop, "lapsed", "fresh");
    await laptop.host.poll().catch(() => null);
    setSystemTime(Date.now() + 400 * DAY);
    await laptop.host.startOver();
    await second.host.poll().catch(() => null);
    const seen = await waitingStart(second.host);
    expect(seen).toMatchObject({ kind: "asked", can: false });
    await expect(second.host.cancelStartOver(seen.id)).rejects.toThrow();
  });

  test("a start that reaches the relay after the app read that there is none stays this computer's only one", async () => {
    const { laptop } = await reinstalled("late");
    const desk = await personDeskKeeping("later", laptop);
    await make(desk, "late", "fresh");
    await desk.host.poll().catch(() => null);
    const real = globalThis.fetch;
    const held: (() => Promise<Response>)[] = [];
    const slow = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (!held.length && init?.method === "POST" && String(input).endsWith("/v1/account/fresh")) {
        held.push(() => real(input, init));
        throw new Error("connection lost");
      }
      return real(input, init);
    };
    globalThis.fetch = Object.assign(slow, { preconnect: real.preconnect });
    await expect(desk.host.startOver()).rejects.toThrow("connection lost");
    globalThis.fetch = real;
    mutate((s) => (s.signin = { access: "dev:later" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "elsewhere", login: "late" });
    await expect(desk.host.startOver()).rejects.toThrow("already asked");
    expect((await held[0]!()).status).toBe(202);
    mutate((s) => (s.signin = { access: "dev:late" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toMatchObject({ kind: "waiting", mine: true });
  });

  test("a look whose answer comes late doesn't undo a start made meanwhile, and the second account stays refused", async () => {
    const { laptop } = await reinstalled("slow");
    const desk = await personDeskKeeping("slower", laptop);
    await make(desk, "slow", "fresh");
    await desk.host.poll().catch(() => null);
    setSystemTime(Date.now() + 6 * 60_000);
    const look = await holdingLook(() => desk.host.poll().catch(() => null));
    const started = desk.host.startOver();
    await Promise.race([started, Bun.sleep(500)]);
    look.release();
    await Promise.all([look.done, started]);
    const asked = await waitingStart(desk.host);
    expect(asked).toMatchObject({ kind: "waiting", mine: true });
    expect(store.startedOver).toMatchObject({ over: false, id: asked.id });
    mutate((s) => (s.signin = { access: "dev:slower" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "elsewhere", login: "slow" });
    await expect(desk.host.startOver()).rejects.toThrow("already asked");
  });

  test("a start or cancel that waits its turn while the account changes does nothing, on either account", async () => {
    const { laptop } = await reinstalled("pressed");
    const desk = await personDeskKeeping("switched", laptop);
    await make(desk, "pressed", "fresh");
    const waitingItsTurn = async (press: () => Promise<void>) => {
      mutate((s) => (s.signin = { access: "dev:pressed" }));
      await desk.host.poll().catch(() => null);
      setSystemTime(Date.now() + 6 * 60_000);
      const look = await holdingLook(() => desk.host.poll().catch(() => null));
      const said = press().then(
        () => "went through",
        (e: Error) => e.message,
      );
      mutate((s) => (s.signin = { access: "dev:switched" }));
      look.release();
      await look.done;
      return said;
    };
    const changed = "Your sign-in changed meanwhile: look again and try once more.";
    expect(await waitingItsTurn(() => desk.host.startOver())).toBe(changed);
    expect(store.startedOver).toBeUndefined();
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "blocked", can: true, cancelled: false });

    mutate((s) => (s.signin = { access: "dev:pressed" }));
    await desk.host.poll().catch(() => null);
    await desk.host.startOver();
    const asked = await waitingStart(desk.host);
    expect(await waitingItsTurn(() => desk.host.cancelStartOver(asked.id))).toBe(changed);
    expect(store.startedOver).toMatchObject({ id: asked.id, over: false });
    mutate((s) => (s.signin = { access: "dev:pressed" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual(asked);
  });

  test("a sign-in that renews itself while a start or cancel waits its turn doesn't stop it", async () => {
    const { laptop } = await reinstalled("renews");
    await make(laptop, "renews", "fresh");
    const real = globalThis.fetch;
    globalThis.fetch = takingRenewed(real);
    const renewing = async (press: () => Promise<void>) => {
      mutate((s) => (s.signin = { access: "dev:renews" }));
      await laptop.host.poll().catch(() => null);
      setSystemTime(Date.now() + 6 * 60_000);
      const look = await holdingLook(() => laptop.host.poll().catch(() => null));
      const done = press();
      mutate((s) => (s.signin = { access: "dev:renews-again" }));
      look.release();
      await Promise.all([look.done, done]);
    };
    try {
      await renewing(() => laptop.host.startOver());
      const asked = await waitingStart(laptop.host);
      expect(asked).toMatchObject({ kind: "waiting", mine: true });
      await renewing(() => laptop.host.cancelStartOver(asked.id));
      expect(store.startedOver).toBeUndefined();
      expect(await start(laptop.host)).toEqual({ kind: "blocked", can: true, cancelled: false });
    } finally {
      globalThis.fetch = real;
    }
  });

  test("a sign-in that renews itself right after the relay took a start doesn't make it look failed; another account does", async () => {
    const { laptop } = await reinstalled("prompt");
    const desk = await personDeskKeeping("other", laptop);
    await make(desk, "prompt", "fresh");
    await desk.host.poll().catch(() => null);
    const real = globalThis.fetch;
    const answers: number[] = [];
    const startingThen = async (access: string) => {
      globalThis.fetch = takingRenewed(real, (status) => {
        answers.push(status);
        mutate((s) => (s.signin = { access }));
      });
      try {
        await desk.host.startOver();
      } finally {
        globalThis.fetch = takingRenewed(real);
      }
    };
    try {
      await startingThen("dev:prompt-again");
      const asked = await waitingStart(desk.host);
      expect(asked).toMatchObject({ kind: "waiting", mine: true });
      expect(store.startedOver).toMatchObject({ id: asked.id, over: false });

      await desk.host.cancelStartOver(asked.id);
      mutate((s) => (s.signin = { access: "dev:prompt" }));
      setSystemTime(Date.now() + DAY + 60_000);
      await expect(startingThen("dev:other")).rejects.toThrow("Your sign-in changed meanwhile");
      expect(answers).toEqual([202, 202]);
      await desk.host.poll().catch(() => null);
      expect(await start(desk.host)).toEqual({ kind: "elsewhere", login: "prompt" });
      mutate((s) => (s.signin = { access: "dev:prompt" }));
      await desk.host.poll().catch(() => null);
      expect(await start(desk.host)).toMatchObject({ kind: "waiting", mine: true });
    } finally {
      globalThis.fetch = real;
    }
  });

  test("an answer that comes after the sign-in changed to another account is thrown away", async () => {
    const { second: guard, laptop } = await reinstalled("left");
    const desk = await personDeskKeeping("right", laptop);
    await make(desk, "left", "fresh");
    await desk.host.poll().catch(() => null);
    await desk.host.startOver();
    const { id } = await waitingStart(desk.host);
    await guard.host.cancelStartOver(id);
    setSystemTime(Date.now() + 6 * 60_000);
    const look = await holdingLook(() => desk.host.poll().catch(() => null));
    mutate((s) => (s.signin = { access: "dev:right" }));
    look.release();
    await look.done;
    expect(store.startedOver).toMatchObject({ id, over: false });
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "elsewhere", login: "left" });
    mutate((s) => (s.signin = { access: "dev:left" }));
    await desk.host.poll().catch(() => null);
    expect(await start(desk.host)).toEqual({ kind: "blocked", can: true, cancelled: true });
  });

  test("a start that never got there blocks the second account for ten minutes, not longer", async () => {
    const { laptop } = await reinstalled("ten");
    const desk = await personDeskKeeping("eleven", laptop);
    await make(desk, "ten", "fresh");
    await desk.host.poll().catch(() => null);
    const lost = () => {
      throw new Error("away");
    };
    await refusing("/v1/account/fresh", lost, () => desk.host.startOver().catch(() => null), "POST");
    const { at } = store.startedOver!.link;
    const secondAt = async (when: number) => {
      setSystemTime(when);
      mutate((s) => (s.signin = { access: "dev:ten" }));
      const back = restarted(desk);
      await back.host.poll().catch(() => null);
      mutate((s) => (s.signin = { access: "dev:eleven" }));
      await back.host.poll().catch(() => null);
      return back.host;
    };
    const inside = await secondAt(at + 2 * AUTH_SKEW_MS - 5_000);
    expect(await start(inside)).toEqual({ kind: "elsewhere", login: "ten" });
    await expect(inside.startOver()).rejects.toThrow("already asked");
    const outside = await secondAt(at + 2 * AUTH_SKEW_MS + 1);
    expect(await start(outside)).toEqual({ kind: "blocked", can: true, cancelled: false });
    await outside.startOver();
    expect(await start(outside)).toMatchObject({ kind: "waiting", mine: true });
  });

  test("after the wait, opened on the second account first: it stays refused, and both end up with one list", async () => {
    const { laptop } = await reinstalled("ahead");
    const desk = await personDeskKeeping("behind", laptop);
    await make(desk, "ahead", "fresh");
    await desk.host.poll().catch(() => null);
    await desk.host.startOver();
    const { ends } = await waitingStart(desk.host);
    const { link } = store.startedOver!;
    setSystemTime(ends + DAY);
    mutate((s) => (s.signin = { access: "dev:behind" }));
    const back = restarted(desk);
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual({ kind: "elsewhere", login: "ahead" });
    await expect(back.host.startOver()).rejects.toThrow("already asked");
    mutate((s) => (s.signin = { access: "dev:ahead" }));
    await back.host.poll();
    expect(back.links()[0]).toEqual(link);
    mutate((s) => (s.signin = { access: "dev:behind" }));
    await back.host.poll().catch(() => null);
    expect(await start(back.host)).toEqual({ kind: "blocked", can: false, cancelled: false });
  });

  test("a computer that already has a device list is offered another account, not a start-over", async () => {
    const user = "listed";
    const { laptop } = await reinstalled(user);
    await make(laptop, user, "fresh");
    mutate((s) => (s.signin = { access: "dev:listed2" }));
    await laptop.host.poll();
    mutate((s) => (s.signin = { access: `dev:${user}` }));
    await laptop.host.poll().catch(() => null);
    expect(await start(laptop.host)).toEqual({ kind: "blocked", can: false, cancelled: false });
    await expect(laptop.host.startOver()).rejects.toThrow("nothing to start over");
  });
});
