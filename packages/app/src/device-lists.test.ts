import { afterEach, expect, test } from "bun:test";

import { certUntil, nextLink, readDeviceList, readListSet, rootLink, type DeviceClaim, type DeviceLink, type DeviceList, type ListSet } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import type { Member } from "@kiwi/core/membership.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { goneOwn, keepAgents, placeList, postBranches, postedKeeps, postedLists, postList, tendLists, type ListsApi, type PlacedApi } from "./device-lists";
import { deniedComputer, revokedComputer } from "./forgotten-computers";

const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  length: 0,
} as Storage;

afterEach(() => store.clear());

const device = async (name: string) => withExchangeKey(await generateIdentity(name));

async function grow(links: DeviceLink[], signer: Identity, body: Parameters<typeof nextLink>[2]): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return [...links, await nextLink(read.list, signer, body)];
}

async function lists() {
  const person = await generateIdentity("jow");
  const desk = await device("desk");
  const phone = await device("phone");
  const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  const added = await grow(root, desk, { op: "add", device: phone.pk, dxpk: phone.xpk!, label: "phone", os: "iOS", as: "phone", approve: false, until: certUntil(Date.now()) });
  const revoked = await grow(added, desk, { op: "revoke", device: phone.pk });
  return { person, desk, phone, added, revoked };
}

const event = (seq: number, from: string, links: DeviceLink[], extra: object = {}, sigOk = true): Message =>
  ({ seq, from, pk: `pk-${from}`, sigOk, kind: "event", body: "", ts: seq, ev: { op: "devices", links, ...extra } }) as unknown as Message;

function channel(messages: Message[]) {
  const asked: number[] = [];
  const cuts: DeviceList[] = [];
  const keeps: Record<string, DeviceClaim>[] = [];
  const api: ListsApi = {
    history: async (since) => {
      asked.push(since);
      return { messages: messages.filter((m) => m.seq > since) };
    },
    cutDevices: async (list, kept) => {
      cuts.push(list);
      keeps.push({ ...kept });
      return [{ name: "jow-2" } as Member];
    },
  };
  return { api, asked, cuts, keeps };
}

const only = (links: DeviceLink[]): ListSet => ({ links, branches: [] });

test("each person's longest posted list is the one kept", async () => {
  const { person, added, revoked } = await lists();
  expect(await postedLists([event(1, "jow", added), event(2, "jow", revoked), event(3, "jow", added)])).toEqual(new Map([[person.pk, only(revoked)]]));
});

test("a list posted under the same name for another person, or unsigned, takes nothing away", async () => {
  const mine = await lists();
  const other = await lists();
  const long = await grow(other.revoked, other.desk, { op: "renew", device: other.desk.pk, until: certUntil(Date.now()) + 1 });
  const { api, cuts } = channel([event(1, "jow", mine.revoked), event(2, "jow", long), event(3, "jow", other.added, {}, false)]);
  const { lists: read } = await tendLists("mc2-same", only([]), api);
  expect(read.get(mine.person.pk)?.revoked).toEqual([mine.phone.pk]);
  expect(cuts.map((l) => l.person).sort()).toEqual([mine.person.pk, other.person.pk].sort());
  expect(await postedLists([event(1, "jow", mine.revoked, {}, false)])).toEqual(new Map());
});

test("lists an older app stored by member name still count, with what's beside them", async () => {
  const { person, phone, desk, added, revoked } = await lists();
  const until = certUntil(Date.now());
  const renewed = await grow(await grow(added, desk, { op: "renew", device: desk.pk, until: until + 1 }), desk, { op: "renew", device: desk.pk, until: until + 2 });
  store.set("mc.devices.seen", JSON.stringify({ "mc2-old": { through: 5, links: { a: added, b: renewed }, branches: { a: [revoked] } } }));
  const { api, asked } = channel([event(6, "a", added)]);
  const got = (await tendLists("mc2-old", only([]), api)).lists.get(person.pk);
  expect(asked).toEqual([5]);
  expect(got).toMatchObject({ version: renewed.length, revoked: [phone.pk] });
  expect(Object.keys(JSON.parse(store.get("mc.devices.seen")!)["mc2-old"].links)).toEqual([person.pk]);
});

test("a computer on hold isn't let in on its own, though it isn't one the person removed", async () => {
  const { person, phone, desk, added } = await lists();
  const laptop = await device("laptop");
  const until = certUntil(Date.now());
  const base = await grow(added, desk, { op: "add", device: laptop.pk, dxpk: laptop.xpk!, label: "laptop", os: "", as: "desktop", approve: true, until });
  const disputed = await grow(base, laptop, { op: "revoke", device: phone.pk });
  const removal = await grow(base, desk, { op: "revoke", device: laptop.pk });
  await tendLists("mc2-hold", only([]), channel([event(1, "a", removal), event(2, "b", disputed)]).api);
  expect([revokedComputer(person.pk, laptop.pk), deniedComputer(person.pk, laptop.pk)]).toEqual([true, true]);
  expect([revokedComputer(person.pk, phone.pk), deniedComputer(person.pk, phone.pk)]).toEqual([false, true]);
  expect(deniedComputer(person.pk, desk.pk)).toBe(false);
  expect(deniedComputer("another-person", phone.pk)).toBe(false);
});

test("a list of the same length that took another's place is posted, and a count from an older app still holds", async () => {
  const { desk, added, revoked } = await lists();
  const renewed = await grow(added, desk, { op: "renew", device: desk.pk, until: certUntil(Date.now()) + 1 });
  const sent: DeviceLink[][] = [];
  const api = { send: async (_: string, o: { ev: { links: DeviceLink[] } }) => sent.push(o.ev.links) };
  expect(await postList("mc2-same", renewed, api)).toBe(true);
  expect(await postList("mc2-same", revoked, api)).toBe(true);
  expect(await postList("mc2-same", revoked, api)).toBe(false);
  store.set("mc.devices.posted", JSON.stringify({ "mc2-count": 3 }));
  expect(await postList("mc2-count", revoked, api)).toBe(false);
  expect(sent).toEqual([renewed, revoked]);
});

test("an owner's pass reads only what's new, cuts once per list version, and hands the newest lists on", async () => {
  const { person, phone, added, revoked } = await lists();
  const ch = channel([event(4, "jow", added), event(9, "jow", revoked)]);
  const first = await tendLists("mc2-a", only([]), ch.api);
  expect(first.cut.map((m) => m.name)).toEqual(["jow-2"]);
  expect(first.lists.get(person.pk)?.revoked).toEqual([phone.pk]);
  const again = await tendLists("mc2-a", only([]), ch.api);
  expect(again.cut).toEqual([]);
  expect(ch.asked).toEqual([0, 9]);
  expect(ch.cuts).toHaveLength(1);
});

test("the owner's own list counts, and a list read in one channel decides in another", async () => {
  const { person, added, revoked } = await lists();
  await tendLists("mc2-a", only([]), channel([event(2, "jow", revoked)]).api);
  const other = channel([event(3, "jow", added)]);
  const got = await tendLists("mc2-b", only([]), other.api);
  expect(got.lists.get(person.pk)?.version).toBe(3);
  expect(other.cuts).toHaveLength(1);
  const own = channel([]);
  expect((await tendLists("mc2-c", only(revoked), own.api)).lists.get(person.pk)?.version).toBe(3);
});

test("a list is posted once per version into each channel", async () => {
  const { added, revoked } = await lists();
  const sent: DeviceLink[][] = [];
  const api = { send: async (_: string, o: { ev: { links: DeviceLink[] } }) => sent.push(o.ev.links) };
  expect(await postList("mc2-a", added, api)).toBe(true);
  expect(await postList("mc2-a", added, api)).toBe(false);
  expect(await postList("mc2-b", added, api)).toBe(true);
  expect(await postList("mc2-a", revoked, api)).toBe(true);
  expect(await postList("mc2-a", [], api)).toBe(false);
  expect(sent.map((l) => l.length)).toEqual([2, 2, 3]);
});

test("a list a phone may have missed is posted again only in one quiet channel the phone is in, and only once 200 messages passed", async () => {
  const { phone, added } = await lists();
  const laptop = await device("laptop");
  const person = await generateIdentity("jow");
  const desk = await device("desk");
  const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  const until = certUntil(Date.now());
  const withPhone = await grow(root, desk, { op: "add", device: phone.pk, dxpk: phone.xpk!, label: "phone", os: "iOS", as: "phone", approve: false, until });
  const withLaptop = await grow(withPhone, desk, { op: "add", device: laptop.pk, dxpk: laptop.xpk!, label: "laptop", os: "Linux", as: "desktop", approve: true, until });
  const heads: Record<string, number> = { busy: 1_000, quiet: 10, away: 5 };
  const apiOf = (code: string): PlacedApi => ({
    send: async () => ++heads[code]!,
    head: async () => heads[code]!,
    members: async () => (code === "away" ? [] : [{ active: true, device: { pk: phone.pk, label: "phone", as: "phone" } }]),
  });
  const codes = ["busy", "quiet", "away"];
  expect(await placeList(codes, added, apiOf)).toEqual([]);
  expect(await placeList(codes, withPhone, apiOf)).toEqual([]);
  expect(await placeList(codes, withLaptop, apiOf)).toEqual(["busy"]);
  expect(await placeList(codes, withLaptop, apiOf)).toEqual([]);
  heads["busy"]! += 199;
  expect(await placeList(codes, withLaptop, apiOf)).toEqual([]);
  heads["busy"]! += 1;
  expect(await placeList(codes, withLaptop, apiOf)).toEqual(["quiet"]);
  heads["busy"]! += 5_000;
  heads["quiet"]! += 50;
  expect(await placeList(codes, withLaptop, apiOf)).toEqual([]);
});

test("with a full storage the lists still go out once, and what was sent before it filled up still counts", async () => {
  const { phone, added } = await lists();
  const person = await generateIdentity("jow");
  const desk = await device("desk");
  const laptop = await device("laptop");
  const until = certUntil(Date.now());
  const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  const withPhone = await grow(root, desk, { op: "add", device: phone.pk, dxpk: phone.xpk!, label: "phone", os: "iOS", as: "phone", approve: false, until });
  const links = await grow(withPhone, desk, { op: "add", device: laptop.pk, dxpk: laptop.xpk!, label: "laptop", os: "Linux", as: "desktop", approve: true, until });
  let head = 10;
  const api: PlacedApi = {
    send: async () => ++head,
    head: async () => head,
    members: async () => [{ active: true, device: { pk: phone.pk, label: "phone", as: "phone" } }],
  };
  await postList("full-a", links, api);
  head += 200;
  const { setItem } = localStorage;
  localStorage.setItem = () => {
    throw new Error("full");
  };
  try {
    expect(await placeList(["full-a"], links, () => api)).toEqual(["full-a"]);
    expect(await placeList(["full-a"], links, () => api)).toEqual([]);
    expect(await postList("full-b", added, api)).toBe(true);
    expect(await postList("full-b", added, api)).toBe(false);
    head += 200;
    expect(await placeList(["full-a"], links, () => api)).toEqual(["full-a"]);
  } finally {
    localStorage.setItem = setItem;
  }
  await postList("full-c", added, api);
  expect(await postList("full-b", added, api)).toBe(false);
  expect(await placeList(["full-a"], links, () => api)).toEqual([]);
});

test("a person's own app logs the cut of its revoked devices once per channel and list version, and never for a list that revokes nothing (T1408)", async () => {
  const { phone, added, revoked } = await lists();
  const asked: DeviceList[] = [];
  const api = {
    goneDevices: async (list: DeviceList) => {
      asked.push(list);
      return [{ name: "jow-2" } as Member];
    },
  };
  expect(await goneOwn("mc2-a", only(added), api)).toEqual([]);
  expect(await goneOwn("mc2-a", only([]), api)).toEqual([]);
  expect((await goneOwn("mc2-a", only(revoked), api)).map((m) => m.name)).toEqual(["jow-2"]);
  expect(await goneOwn("mc2-a", only(revoked), api)).toEqual([]);
  expect((await goneOwn("mc2-b", only(revoked), api)).map((m) => m.name)).toEqual(["jow-2"]);
  expect(asked.map((l) => l.revoked)).toEqual([[phone.pk], [phone.pk]]);
});

test("a pass keeps the lists it read, so the app can tell a request from a forgotten computer (T2622)", async () => {
  const { person, phone, revoked } = await lists();
  const { api } = channel([event(1, "jow", revoked)]);
  await tendLists("mc2-forgot", only([]), api);
  expect(revokedComputer(person.pk, phone.pk)).toBe(true);
  expect(revokedComputer(person.pk, "someone-else")).toBe(false);
  expect(revokedComputer("another-person", phone.pk)).toBe(false);
});

test("keeps for a forgotten computer's agents reach the cut: signed ones read from the log, and this app's own before it posts them (T1467)", async () => {
  const { revoked } = await lists();
  const keep = { device: "mac", agents: [{ pk: "pk-tortoise", vouch: "sig" }] };
  const posted = [event(1, "jow", revoked, { keep }), event(2, "forger", revoked, { keep: { device: "evil", agents: [{ pk: "pk-other", vouch: "x" }] } }, false)];
  expect(postedKeeps(posted)).toEqual({ "pk-tortoise": { links: revoked, device: "mac", vouch: "sig" } });

  const read = channel(posted);
  await tendLists("mc2-k", only([]), read.api);
  expect(read.keeps).toEqual([{ "pk-tortoise": { links: revoked, device: "mac", vouch: "sig" } }]);

  keepAgents("mc2-own", revoked, { device: "mac", agents: [{ pk: "pk-a", vouch: "a" }] });
  keepAgents("mc2-own", revoked, {
    device: "mac",
    agents: [
      { pk: "pk-b", vouch: "b" },
      { pk: "pk-a", vouch: "a2" },
    ],
  });
  const own = channel([]);
  await tendLists("mc2-own", only(revoked), own.api);
  expect(own.keeps).toEqual([{ "pk-a": { links: revoked, device: "mac", vouch: "a2" }, "pk-b": { links: revoked, device: "mac", vouch: "b" } }]);
  const other = channel([]);
  await tendLists("mc2-else", only(revoked), other.api);
  expect(other.keeps).toEqual([{}]);
});

test("this app's keep rides on its next post into that channel only, and its own cut log honors it (T1467)", async () => {
  const { added, revoked } = await lists();
  keepAgents("mc2-a", revoked, { device: "mac", agents: [{ pk: "pk-a", vouch: "a" }] });
  const sent: object[] = [];
  const api = { send: async (_: string, o: { ev: object }) => sent.push(o.ev) };
  await postList("mc2-a", revoked, api);
  await postList("mc2-b", added, api);
  expect(sent).toEqual([
    { op: "devices", links: revoked, keep: { device: "mac", agents: [{ pk: "pk-a", vouch: "a" }] } },
    { op: "devices", links: added },
  ]);
  const asked: Record<string, DeviceClaim>[] = [];
  const gone = { goneDevices: async (_: DeviceList, keeps: Record<string, DeviceClaim>) => (asked.push({ ...keeps }), []) };
  await goneOwn("mc2-a", only(revoked), gone);
  await goneOwn("mc2-b", only(revoked), gone);
  expect(asked).toEqual([{ "pk-a": { links: revoked, device: "mac", vouch: "a" } }, {}]);
});

test("a list beside the owner's in the same event is heard too, but not another person's or an unsigned one", async () => {
  const { person, desk, phone, added, revoked } = await lists();
  const other = await lists();
  const until = certUntil(Date.now());
  const renewed = await grow(await grow(added, desk, { op: "renew", device: desk.pk, until: until + 1 }), desk, { op: "renew", device: desk.pk, until: until + 2 });
  const heard = async (branches: DeviceLink[][], sigOk = true) =>
    (await postedLists([{ seq: 1, from: "a", sigOk, kind: "event", ev: { op: "devices", links: renewed, branches } }] as unknown as Message[])).get(person.pk);
  expect(await heard([revoked, other.revoked])).toEqual({ links: renewed, branches: [revoked] });
  expect((await readListSet(renewed, [revoked]))!.revoked).toEqual([phone.pk]);
  expect(await heard([revoked], false)).toBeUndefined();
});

test("each list beside the owner's goes out once per channel, in its own event, and one that fails doesn't hold back the rest", async () => {
  const { added, revoked } = await lists();
  const other = await lists();
  const sent: unknown[] = [];
  let failing = true;
  const api = {
    send: async (_body: string, opts: { ev: { branches?: DeviceLink[][] } }) => {
      if (failing && opts.ev.branches![0] === revoked) throw new Error("too large");
      return sent.push(opts.ev);
    },
  };
  expect(await postBranches("mc2-a", added, [revoked, other.revoked], api)).toBe(1);
  failing = false;
  expect(await postBranches("mc2-a", added, [revoked, other.revoked], api)).toBe(1);
  expect(await postBranches("mc2-a", added, [revoked, other.revoked], api)).toBe(0);
  expect(await postBranches("mc2-b", [], [revoked], api)).toBe(0);
  expect(sent).toEqual([
    { op: "devices", links: added, branches: [other.revoked] },
    { op: "devices", links: added, branches: [revoked] },
  ]);
  expect(await postBranches("mc2-b", added, [revoked], api)).toBe(1);
});
