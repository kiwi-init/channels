import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import type { DeviceLink } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { tendOwned } from "../packages/app/src/approval-tend.ts";
import type { ChannelIdentityView, PublicPerson } from "../desktop/src/bridge.ts";
import { createDeviceHost, createEnrollee, type DeviceHost } from "../desktop/src/devices.ts";
import { useHost } from "../desktop/src/host.ts";
import { storeDeviceHost } from "../desktop/src/ipc/devices.ts";
import { Keyring } from "../desktop/src/keyring.ts";
import { answerKeys, type KeysAnswer, type KeysAsk } from "../desktop/src/keys-host.ts";
import { acceptSeat, channelAccess, withAccess } from "../desktop/src/seats.ts";
import { mutate, openStore, personPk, store } from "../desktop/src/store.ts";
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
  const entry = process.env["PHONE_ENGINE"] ?? "../ios/engine/main.ts";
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

async function laterDesk(first: Desk, user: string): Promise<Desk> {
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
  const host = createDeviceHost({
    ...base,
    person: () => null,
    device: () => held.device,
    saveDevice: (d) => void (held.device = d),
    links: () => held.links,
    saveLinks: (l) => void (held.links = l),
    channels: () => held.seats.flatMap((c) => (c.code ? [{ label: c.label, code: c.code }] : [])),
    wipe: () => {},
  });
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
  return { host, ring, channels: () => held.seats, links: () => held.links, person: () => held.who!.pk };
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

const posted = new Map<string, number>();

async function tellChannels(desk: Desk): Promise<void> {
  const links = desk.links();
  for (const c of desk.channels()) {
    if (!c.code || !c.access || (posted.get(c.pk) ?? 0) >= links.length) continue;
    await desk.ring.call(c.code, "send", "updated their list of devices", { kind: "event", ev: { op: "devices", links } });
    posted.set(c.pk, links.length);
  }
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

async function refusing<T>(path: string, answer: () => Response, run: () => Promise<T>, times = Number.POSITIVE_INFINITY): Promise<{ refused: number; got: T }> {
  const real = globalThis.fetch;
  let refused = 0;
  const fake = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!new URL(url).pathname.endsWith(path) || (path === "/requests" && init?.method !== "POST") || refused >= times) return real(input, init);
    refused++;
    return answer();
  };
  globalThis.fetch = Object.assign(fake, { preconnect: real.preconnect });
  try {
    const got = await run();
    return { refused, got };
  } finally {
    globalThis.fetch = real;
  }
}

const trouble = (host: DeviceHost): Promise<string | null> =>
  host.poll().then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );

describe("a signed-in phone follows the desktop's channels", () => {
  test("a channel made in the app reaches the phone", async () => {
    const desk = await personDesk("made");
    const first = await make(desk, "made", "first");
    await signInPhone(desk, "made");
    expect(await settle([desk], has(first))).toBe(true);
    const second = await make(desk, "made", "second");
    expect(await settle([desk], has(second))).toBe(true);
  });

  test("a deleted channel goes from the phone", async () => {
    const desk = await personDesk("deleted");
    const first = await make(desk, "deleted", "first");
    const second = await make(desk, "deleted", "second");
    await signInPhone(desk, "deleted");
    expect(await settle([desk], () => has(first)() && has(second)())).toBe(true);
    await link(desk, second).close();
    await desk.ring.forget(second);
    expect(await settle([desk], lacks(second))).toBe(true);
    expect(has(first)()).toBe(true);
  });

  test("the last channel deleted goes from the phone too", async () => {
    const desk = await personDesk("last");
    const only = await make(desk, "last", "only");
    await signInPhone(desk, "last");
    expect(await settle([desk], has(only))).toBe(true);
    await link(desk, only).close();
    await desk.ring.forget(only);
    expect(await settle([desk], lacks(only))).toBe(true);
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
    await link(desk, maya.code).leave();
    await desk.ring.forget(maya.code);
    expect(await settle([desk], lacks(maya.code))).toBe(true);
  });

  test("a channel made on a desktop added after the phone signed in reaches it", async () => {
    const desk = await personDesk("later");
    const first = await make(desk, "later", "first");
    await signInPhone(desk, "later");
    expect(await settle([desk], has(first))).toBe(true);
    const laptop = await laterDesk(desk, "later");
    const second = await make(laptop, "later", "second");
    expect(await settle([desk, laptop], has(second))).toBe(true);
  });

  const addedWhileClosed = async (user: string, lines: number) => {
    const desk = await personDesk(user);
    const first = await make(desk, user, "first");
    await signInPhone(desk, user);
    expect(await settle([desk], has(first))).toBe(true);
    const asleep = saved();
    await phone({ op: "start", saved: { relay, person: null, seats: [] } });
    const laptop = await laterDesk(desk, user);
    await tellChannels(desk);
    await Promise.all(Array.from({ length: lines }, (_, i) => desk.ring.call(first, "send", `line ${i}`, { kind: "msg" })));
    const second = await make(laptop, user, "second");
    await laptop.host.poll();
    pushes.length = 0;
    pushes.push({ type: "saved", saved: asleep });
    await phone({ op: "start", saved: asleep });
    expect(await settle([desk, laptop], has(second))).toBe(true);
  };

  test("a desktop added while the phone was closed counts on the phone after a few messages", () => addedWhileClosed("quiet", 5));

  test("a desktop added while the phone was closed counts on the phone after many messages", () => addedWhileClosed("busy", 450));

  test("a join request that failed once is asked again", async () => {
    const desk = await personDesk("again");
    const first = await make(desk, "again", "first");
    await signInPhone(desk, "again");
    expect(await settle([desk], has(first))).toBe(true);
    const second = await make(desk, "again", "second");
    await desk.host.poll();
    const { refused } = await refusing(
      "/requests",
      () => Response.json({ error: "try again" }, { status: 503 }),
      async () => {
        await phone({ op: "nudge" });
        await Bun.sleep(2_000);
      },
      1,
    );
    expect(refused).toBe(1);
    expect(await settle([desk], has(second))).toBe(true);
  });

  test("the desktop says so when the relay doesn't take its list", async () => {
    const desk = await personDesk("silent");
    await make(desk, "silent", "first");
    const { refused, got } = await refusing(
      "/book",
      () => Response.json({ error: "away" }, { status: 503 }),
      () => trouble(desk.host),
    );
    expect(refused).toBeGreaterThan(0);
    expect(got).not.toBeNull();
  });

  test("the desktop says so when it isn't signed in", async () => {
    const desk = await personDesk("out");
    await make(desk, "out", "first");
    mutate((s) => (s.signin = undefined));
    expect(await trouble(desk.host)).not.toBeNull();
  });
});
