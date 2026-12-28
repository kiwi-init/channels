import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bookClient } from "@kiwi/core/book.ts";
import { Channel } from "@kiwi/core/client.ts";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { tendOwned } from "../packages/app/src/approval-tend.ts";
import { placeList, postList } from "../packages/app/src/device-lists.ts";
import type { ChannelIdentityView, PublicPerson } from "../desktop/src/bridge.ts";
import { createDeviceHost, createEnrollee, type DeviceHost } from "../desktop/src/devices.ts";
import { useHost } from "../desktop/src/host.ts";
import { storeDeviceHost } from "../desktop/src/ipc/devices.ts";
import { Keyring } from "../desktop/src/keyring.ts";
import { answerKeys, type KeysAnswer, type KeysAsk } from "../desktop/src/keys-host.ts";
import { acceptSeat, channelAccess, withAccess } from "../desktop/src/seats.ts";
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

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-phone-follows-"));
let server: ReturnType<typeof startRelay>;
let relay: string;
let engine: Engine;
const pushes: Push[] = [];

useHost(fakeHost().host);

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, human: devHumanAuth(), devNoRateLimits: true });
  relay = server.url.origin;
  const entry = "../ios/engine/main.ts";
  await import(entry);
  engine = (globalThis as unknown as { kiwi: Engine }).kiwi;
  engine.listen((p) => void pushes.push(p));
});

beforeEach(async () => {
  await phone({ op: "start", saved: { relay, person: null, seats: [] } });
  pushes.length = 0;
});

afterAll(async () => {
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
    prove: async () => null,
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

async function signInPhone(desk: Desk, user: string): Promise<void> {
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
  await phone({ op: "enrollFinish" });
}

const saved = (): Saved => {
  const p = pushes.findLast((x) => x.type === "saved");
  if (p?.type !== "saved") throw new Error("the phone saved nothing");
  return p.saved;
};
const has = (code: string) => () => saved().seats.some((c) => c.code === code && !!c.access);
const lacks = (code: string) => () => !saved().seats.some((c) => c.code === code);

async function settle(desks: Desk[], done: () => boolean, also: () => Promise<unknown> = async () => {}): Promise<boolean> {
  const until = Date.now() + 20_000;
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

describe("a signed-in phone follows the desktop's channels", () => {
  test("a channel left on the desktop goes from the phone", async () => {
    const desk = await personDesk("left");
    const mine = await make(desk, "left", "mine");
    const maya = await setupChannel(relay, { ownerName: "maya", personName: "Maya", human: "dev:maya" });
    const seat = await joinPerson(maya, "jow", desk.key);
    mutate((s) => s.channels.push({ label: "mayas", code: maya.code, idName: "jow", pk: seat.id.pk, sk: seat.id.sk, roomId: maya.roomId, access: seat.ch.access }));
    await signInPhone(desk, "left");
    const owner = () => maya.ownerCh.autoApprove(maya.person.pk, [], []).catch(() => []);
    expect(await settle([desk], () => has(mine)() && has(maya.code)(), owner)).toBe(true);
    await link(desk, maya.code).leave();
    await desk.ring.forget(maya.code);
    expect(await settle([desk], lacks(maya.code))).toBe(true);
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
