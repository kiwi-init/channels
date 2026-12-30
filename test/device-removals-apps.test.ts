import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  addBranch,
  certUntil,
  checkDevice,
  claimDevice,
  continuesList,
  currentDevice,
  mergeLists,
  nextLink,
  readDeviceList,
  readListSet,
  rootLink,
  speaksForPerson,
  type DeviceLink,
  type DeviceLinkBody,
  type ListSet,
} from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import type { Computer } from "@kiwi/core/client/delegations.ts";
import { ownComputers } from "../packages/app/src/delegations.ts";
import { goneOwn, tendLists } from "../packages/app/src/device-lists.ts";
import type { DeviceList } from "@kiwi/core/devices.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { createDeviceHost, type DeviceHost } from "../desktop/src/devices.ts";
import type { Push, Reply, Saved } from "../ios/engine/wire.ts";

const at = Date.now();
const id = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));
const [person, desk, laptop, box, phone, tablet] = await Promise.all([id("person"), id("desk"), id("laptop"), id("box"), id("phone"), id("tablet")]);
const named = { pk: person.pk, xpk: person.xpk!, name: "person" };
const add = (who: Identity, as: "desktop" | "computer" | "phone"): DeviceLinkBody => ({
  op: "add",
  device: who.pk,
  dxpk: who.xpk!,
  label: who.name,
  os: "",
  as,
  approve: as === "desktop",
  until: certUntil(at),
});
const renew = (who: Identity, by = 1): DeviceLinkBody => ({ op: "renew", device: who.pk, until: certUntil(at) + by });
const revoke = (who: Identity): DeviceLinkBody => ({ op: "revoke", device: who.pk });

async function grow(links: DeviceLink[], ...steps: [Identity, DeviceLinkBody][]): Promise<DeviceLink[]> {
  let out = links;
  for (const [signer, body] of steps) {
    const read = await readDeviceList(out);
    if (!read.ok) throw new Error(read.why);
    out = [...out, await nextLink(read.list, signer, body, at)];
  }
  return out;
}

const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "", as: "desktop" }, at)];
const base = await grow(root, [desk, add(laptop, "desktop")], [desk, add(box, "computer")], [desk, add(phone, "phone")]);
const longer = await grow(base, [laptop, renew(laptop)], [laptop, renew(laptop, 2)]);
const removal = await grow(base, [desk, revoke(laptop)]);
const adding = await grow(longer, [laptop, add(tablet, "desktop")]);
const only = (links: DeviceLink[]): ListSet => ({ links, branches: [] });

describe("lists of one person merged", () => {
  test("a removal counts whichever list is longer or comes first", async () => {
    for (const sets of [
      [longer, removal],
      [removal, longer],
    ]) {
      const list = (await mergeLists(sets.map(only))).get(person.pk)!;
      expect(list.version).toBe(longer.length);
      expect(list.revoked).toEqual([laptop.pk]);
      expect(list.revokes.map((r) => [r.label, r.by])).toEqual([["laptop", desk.pk]]);
      expect(speaksForPerson(list, laptop.pk)).toBe(false);
      expect(speaksForPerson(list, desk.pk)).toBe(true);
    }
  });

  test("the app's own list stays the main one, and grows only by a list that continues it", async () => {
    const own = await grow(base, [desk, renew(desk)]);
    expect((await mergeLists([only(longer), only(removal)], only(own))).get(person.pk)).toMatchObject({ version: own.length, revoked: [laptop.pk] });
    expect((await mergeLists([only(longer)], only(base))).get(person.pk)?.version).toBe(longer.length);
  });

  test("a removal by a removed device pauses its target, which is then neither listed nor cut", async () => {
    const back = await grow(base, [laptop, revoke(desk)], [laptop, renew(laptop)]);
    const list = (await mergeLists([only(back), only(removal)])).get(person.pk)!;
    expect(list.revoked).toEqual([]);
    expect(currentDevice(list, desk.pk)).toBeNull();
    expect(currentDevice(list, laptop.pk)).toBeNull();
  });

  test("another person's list, or one that doesn't hold up, changes nothing", async () => {
    const stranger = await id("stranger");
    const theirs = [await rootLink(stranger, { pk: laptop.pk, xpk: laptop.xpk!, label: "laptop", os: "", as: "desktop" }, at)];
    const forged = [...base, { ...removal.at(-1)!, pk: person.pk }];
    const lists = await mergeLists([{ links: longer, branches: [theirs, forged] }, only(theirs), only(forged)]);
    expect(lists.get(person.pk)).toMatchObject({ version: longer.length, revoked: [] });
    expect([...lists.keys()].sort()).toEqual([person.pk, stranger.pk].sort());
  });
});

describe("a join claim is judged by every list the owner's app heard", () => {
  const claims = async (who: Identity, links: DeviceLink[], sets: ListSet[]) => {
    const lists = await mergeLists(sets);
    return checkDevice(await claimDevice(who, links, "room", "member"), "room", "member", (p) => lists.get(p));
  };

  test("a longer list of its own doesn't bring a removed device, or one it added, back", async () => {
    expect(await claims(laptop, longer, [only(removal)])).toBeNull();
    expect(await claims(tablet, adding, [only(removal)])).toBeNull();
    expect(await claims(tablet, adding, [only(adding), only(removal)])).toBeNull();
  });

  test("a device nothing speaks against still joins, on an older, a newer or another list", async () => {
    for (const links of [base, removal, longer]) expect((await claims(box, links, [only(longer), only(removal)]))?.device.device).toBe(box.pk);
    expect((await claims(tablet, adding, [only(base)]))?.device.device).toBe(tablet.pk);
  });
});

describe("the owner's app", () => {
  const store = new Map<string, string>();
  beforeAll(() => {
    globalThis.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    } as Storage;
  });
  beforeEach(() => store.clear());

  const posted = (seq: number, from: string, links: DeviceLink[]) =>
    ({ seq, from, pk: `pk-${from}`, sigOk: true, kind: "event", body: "", ts: seq, ev: { op: "devices", links } }) as unknown as Message;
  const channel = (messages: Message[]) => {
    const cuts: string[][] = [];
    return {
      cuts,
      messages,
      history: async (since: number) => ({ messages: messages.filter((m) => m.seq > since) }),
      cutDevices: async (list: DeviceList) => (cuts.push(list.revoked), []),
    };
  };

  test("cuts a device removed on a shorter list, once, even after its sender moved on to the longer one", async () => {
    const ch = channel([posted(1, "jow", longer)]);
    await tendLists("apps-a", only([]), ch);
    expect(ch.cuts).toEqual([]);
    ch.messages.push(posted(2, "jow-2", removal));
    await tendLists("apps-a", only([]), ch);
    ch.messages.push(posted(3, "jow-2", longer));
    const { lists } = await tendLists("apps-a", only([]), ch);
    expect(ch.cuts).toEqual([[laptop.pk]]);
    expect(lists.get(person.pk)?.revoked).toEqual([laptop.pk]);
  });

  test("logs its own removals from a list beside its own", async () => {
    const told: string[][] = [];
    const api = { goneDevices: async (list: DeviceList) => (told.push(list.revoked), []) };
    await goneOwn("apps-b", only(longer), api);
    await goneOwn("apps-b", { links: longer, branches: [removal] }, api);
    await goneOwn("apps-b", { links: longer, branches: [removal] }, api);
    expect(told).toEqual([[laptop.pk]]);
  });

  test("renews no delegation for a computer that is removed or paused", async () => {
    const stored = [{ machinePk: box.pk, machineXpk: box.xpk!, personPk: person.pk }];
    const keys = (c: Computer[]) => c.map((x) => x.pk);
    const gone = await grow(base, [desk, revoke(box)]);
    const disputed = await grow(base, [laptop, revoke(box)]);
    expect(keys(ownComputers(person.pk, stored, (await readListSet(longer, []))!))).toEqual([box.pk]);
    expect(keys(ownComputers(person.pk, stored, (await readListSet(longer, [gone]))!))).toEqual([]);
    expect(keys(ownComputers(person.pk, stored, (await readListSet(removal, [disputed]))!))).toEqual([]);
  });
});

interface Desk {
  during: (() => Promise<unknown>) | null;
  host: DeviceHost;
  held: { links: DeviceLink[]; branches: DeviceLink[][]; wiped: boolean; saves: number };
  relay: { links: DeviceLink[]; readers: string[] };
}

function app(me: Identity, links: DeviceLink[], kept: DeviceLink[], key: Identity | null = null): Desk {
  const held: Desk["held"] = { links, branches: [], wiped: false, saves: 0 };
  const relay: Desk["relay"] = { links: kept, readers: [] };
  const desk = { during: null } as Desk;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { links: DeviceLink[]; boxes?: object }) : null;
    if (pathname.endsWith("/book")) {
      if (body) relay.readers = Object.keys(body.boxes!).sort();
      return body ? new Response(null, { status: 204 }) : Response.json({ slots: [], links: relay.links });
    }
    if (pathname === "/v1/account/fresh") return Response.json({ fresh: null });
    if (pathname !== "/v1/account") return Response.json({}, { status: 404 });
    if (!body) return Response.json({ user: "dev_x", links: relay.links });
    if (!continuesList(body.links, relay.links)) return Response.json({ error: "that list doesn't extend the one kept" }, { status: 409 });
    relay.links = body.links;
    const work = desk.during;
    desk.during = null;
    await work?.();
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const host = createDeviceHost({
    relayUrl: () => "http://relay.test",
    token: async () => "dev:x",
    person: () => key,
    who: () => named,
    device: () => me,
    saveDevice: () => {},
    links: () => held.links,
    branches: () => held.branches,
    saveLinks: (l, b) => void Object.assign(held, { links: l, branches: b, saves: held.saves + 1 }),
    channels: () => [{ label: "general", code: "mc2-code" }],
    label: () => me.name,
    os: () => "",
    wipe: () => void (held.wiped = true),
    fetchImpl,
  });
  return Object.assign(desk, { host, held, relay });
}

describe("the desktop app", () => {
  test("keeps its own removal when the relay holds a longer list without it", async () => {
    const d = app(desk, removal, longer);
    await d.host.poll();
    expect(d.held).toMatchObject({ links: longer, branches: [removal] });
    expect(d.relay.readers).toEqual([desk.pk, phone.pk].sort());
    const news = (await d.host.news())!;
    expect(news).toMatchObject({ links: longer, branches: [removal], removed: null });
    expect(news.revokes.map((r) => [r.label, r.by])).toEqual([["laptop", "desk"]]);
    await d.host.forget(laptop.pk);
    expect((await readDeviceList(d.relay.links)).ok).toBe(true);
    expect(d.relay.links.at(-1)).toMatchObject({ op: "revoke", device: laptop.pk, pk: desk.pk });
  });

  test("hears a removal on a shorter list than its own, and says nothing twice", async () => {
    const d = app(desk, longer, longer);
    await d.host.poll();
    d.relay.links = removal;
    await d.host.poll();
    expect(d.held).toMatchObject({ links: longer, branches: [removal] });
    const { saves } = d.held;
    await d.host.poll();
    expect(d.held.saves).toBe(saves);
  });

  test("wipes itself when a list beside its own removes it", async () => {
    const d = app(laptop, longer, longer);
    await d.host.poll();
    d.relay.links = removal;
    expect(await d.host.poll()).toBeNull();
    expect(d.held.wiped).toBe(true);
    expect((await d.host.news())?.removed).toEqual({ wiped: true, by: "desk" });
  });

  test("a removal by a device it removed pauses it: it keeps its keys and signs nothing", async () => {
    const back = await grow(base, [laptop, revoke(desk)], [laptop, renew(laptop)]);
    for (const running of [true, false]) {
      const d = app(desk, removal, running ? removal : back);
      if (running) {
        await d.host.poll();
        d.relay.links = back;
        await d.host.poll();
        await expect(d.host.renew(box.pk)).rejects.toThrow("can't change your devices");
      } else await expect(d.host.poll()).rejects.toThrow("isn't in your device list");
      expect(d.held).toMatchObject({ links: removal, branches: [back], wiped: false });
      expect((await d.host.news())?.removed).toBeNull();
    }
  });

  test("a removal heard while it sends a change of its own stays", async () => {
    const d = app(desk, longer, longer);
    await d.host.poll();
    d.during = async () => {
      const sent = d.relay.links;
      d.relay.links = removal;
      await d.host.list();
      d.relay.links = sent;
    };
    await d.host.renew(box.pk);
    expect(d.held.links).toEqual(d.relay.links);
    expect(d.held.branches).toEqual([removal]);
  });

  test("a device held back gets no channel book and lists no computer", async () => {
    const d = app(desk, removal, adding);
    await d.host.poll();
    expect(d.relay.readers).toEqual([desk.pk, phone.pk].sort());
    const t = app(tablet, adding, adding);
    await t.host.poll();
    t.held.branches = addBranch(adding, [], removal)!;
    const spare = await id("spare");
    expect(await t.host.addComputer({ pk: spare.pk, xpk: spare.xpk!, label: "spare", os: "" })).toBeNull();
    await expect(t.host.forget(desk.pk)).rejects.toThrow("can't change your devices");
  });
});

describe("the phone engine", () => {
  interface Engine {
    ask(json: string): Promise<string>;
    listen(next: (p: Push) => void): void;
  }
  let engine: Engine;
  let answer: DeviceLink[] = base;
  let asked = 0;
  const pushes: Push[] = [];
  const real = globalThis.fetch;

  const ask = async (request: object) => {
    const reply = JSON.parse(await engine.ask(JSON.stringify(request))) as Reply;
    if (!reply.ok) throw new Error(reply.error);
  };
  const key = { name: phone.name, pk: phone.pk, sk: phone.sk, xpk: phone.xpk!, xsk: phone.xsk! };
  const start = (links: DeviceLink[], branches?: DeviceLink[][]) =>
    ask({ op: "start", saved: { relay: "http://relay.test", person: null, seats: [], device: { key, links, person: named, ...(branches ? { branches } : {}) } } satisfies Saved });
  const hears = async (links: DeviceLink[]) => {
    answer = links;
    const before = asked;
    await ask({ op: "nudge" });
    for (let i = 0; i < 100 && asked === before; i++) await Bun.sleep(10);
    await Bun.sleep(100);
  };
  const kept = () => {
    const p = pushes.findLast((x) => x.type === "saved");
    return p?.type === "saved" ? p.saved.device : null;
  };

  beforeAll(async () => {
    const fake = async () => {
      asked++;
      return Response.json({ slots: [], links: answer });
    };
    globalThis.fetch = Object.assign(fake, { preconnect: real.preconnect });
    const entry = "../ios/engine/main.ts";
    await import(entry);
    engine = (globalThis as unknown as { kiwi: Engine }).kiwi;
    engine.listen((p) => void pushes.push(p));
  });
  beforeEach(async () => {
    answer = base;
    await start(base);
    await Bun.sleep(100);
    pushes.length = 0;
  });
  afterAll(async () => {
    await ask({ op: "start", saved: { relay: "http://relay.test", person: null, seats: [] } });
    globalThis.fetch = real;
  });

  test("keeps a removal from a list beside its own, says there are two, and saves it once", async () => {
    await hears(longer);
    expect(kept()).toMatchObject({ links: longer });
    await hears(removal);
    expect(kept()).toMatchObject({ links: longer, branches: [removal] });
    expect(pushes.findLast((p) => p.type === "twoLists")).toEqual({ type: "twoLists", on: true });
    const saves = pushes.filter((p) => p.type === "saved").length;
    await hears(removal);
    expect(pushes.filter((p) => p.type === "saved")).toHaveLength(saves);
  });

  test("signs out when a list beside its own removes it, naming the device that did", async () => {
    await hears(longer);
    await hears(await grow(base, [desk, revoke(phone)]));
    expect(pushes.findLast((p) => p.type === "removed")).toEqual({ type: "removed", by: "desk" });
  });

  test("a removal by a removed device only pauses it", async () => {
    await hears(removal);
    await hears(await grow(base, [laptop, revoke(phone)]));
    expect(pushes.some((p) => p.type === "removed")).toBe(false);
    expect(kept()?.branches).toHaveLength(1);
  });
});
