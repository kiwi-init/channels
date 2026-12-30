import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { certUntil, checkDevice, checkKeep, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { certifyMachine } from "@kiwi/core/person.ts";
import { keepProof, loadMachine, newMachine, saveMachine, takeDeviceList, type MachineFile } from "../src/machine.ts";
import { readKeepAsk } from "../src/daemon/protocol.ts";

let home = "";
const prevHome = process.env.KIWI_HOME;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-machine-list-"));
  process.env.KIWI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

const key = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));

async function grow(links: DeviceLink[], signer: Identity, body: DeviceLinkBody): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return [...links, await nextLink(read.list, signer, body, Date.now())];
}

async function enrolled(): Promise<{ person: Identity; desk: Identity; m: MachineFile; links: DeviceLink[] }> {
  const person = await key("person");
  const desk = await key("desk");
  const m = await newMachine("https://relay.example");
  const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  const links = await grow(root, desk, { op: "add", device: m.identity.pk, dxpk: m.identity.xpk!, label: "box", os: "Linux", as: "computer", approve: false, until: certUntil(Date.now()) });
  saveMachine({ ...m, device: { person: { pk: person.pk, name: "jow", xpk: person.xpk! }, links } });
  return { person, desk, m, links };
}

test("a longer list of this computer's person, seen in a channel, replaces the kept one", async () => {
  const { desk, links } = await enrolled();
  const longer = await grow(links, desk, { op: "renew", device: loadMachine()!.identity.pk, until: certUntil(Date.now()) + 1000 });
  expect(await takeDeviceList(longer)).toBe("longer");
  expect(loadMachine()?.device?.links).toEqual(longer);
});

test("the same list, a shorter one, another person's or a forged one leaves machine.json alone", async () => {
  const { desk, links } = await enrolled();
  const longer = await grow(links, desk, { op: "renew", device: desk.pk, until: certUntil(Date.now()) });
  expect(await takeDeviceList(links)).toBeNull();
  expect(await takeDeviceList(links.slice(0, 1))).toBeNull();
  const other = await key("other");
  expect(await takeDeviceList([await rootLink(other, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })])).toBeNull();
  const forged = [...links, { ...longer[2]!, at: longer[2]!.at + 1 }];
  expect(await takeDeviceList(forged)).toBeNull();
  expect(await takeDeviceList("not a list")).toBeNull();
  expect(loadMachine()?.device?.links).toEqual(links);
});

const adds = (d: Identity): DeviceLinkBody => ({ op: "add", device: d.pk, dxpk: d.xpk!, label: d.name, os: "macOS", as: "desktop", approve: true, until: certUntil(Date.now()) });

async function withRemovedApp() {
  const e = await enrolled();
  const lost = await key("lost");
  const before = await grow(e.links, e.desk, adds(lost));
  const kept = await grow(before, e.desk, { op: "revoke", device: lost.pk });
  saveMachine({ ...loadMachine()!, device: { person: { pk: e.person.pk, name: "jow", xpk: e.person.xpk! }, links: kept } });
  const renew = (signer: Identity, links: DeviceLink[], device: string, more = 0) => grow(links, signer, { op: "renew", device, until: certUntil(Date.now()) + more });
  return { ...e, lost, before, kept, renew };
}

test("a longer list that a removed app branched off before its removal is refused, and noted once", async () => {
  const { desk, lost, before, kept, renew, m } = await withRemovedApp();
  let branch = await grow(before, lost, { op: "revoke", device: desk.pk });
  branch = await renew(lost, branch, m.identity.pk);
  expect(branch.length).toBeGreaterThan(kept.length);
  expect(await takeDeviceList(branch)).toBe("split");
  const noted = loadMachine()!.device!;
  expect(noted.links).toEqual(kept);
  expect(noted.split?.kind).toBe("open");
  expect(await takeDeviceList(branch)).toBeNull();
  expect(await takeDeviceList(await renew(lost, branch, m.identity.pk, 5))).toBeNull();
  expect(await takeDeviceList(await renew(lost, before, lost.pk, 9))).toBeNull();
  expect(loadMachine()!.device).toEqual(noted);

  const next = await renew(desk, kept, desk.pk, 7);
  expect(await takeDeviceList(next)).toBe("longer");
  expect(loadMachine()!.device!.links).toEqual(next);
  expect(loadMachine()!.device!.split?.kind).toBe("past");
  expect(await takeDeviceList(branch)).toBeNull();
  expect(loadMachine()!.device!.split?.kind).toBe("past");
});

test("a branch as long as the kept list or shorter is noted too, and an older part of the kept list is not", async () => {
  const { desk, before, kept, renew } = await withRemovedApp();
  expect(await takeDeviceList(before)).toBeNull();
  expect(loadMachine()!.device!.split).toBeUndefined();
  const other = await renew(desk, before, desk.pk, 3);
  expect(other.length).toBe(kept.length);
  expect(await takeDeviceList(other)).toBe("split");
  expect(loadMachine()!.device!.links).toEqual(kept);
});

test("a list this computer was removed from never comes back by a replay of an older one, also with its person's cert", async () => {
  const { person, desk, m, links } = await enrolled();
  const cert = await certifyMachine(person, { pk: m.identity.pk, xpk: m.identity.xpk!, label: "box" });
  saveMachine({ ...loadMachine()!, ...{ cert, person: { pk: person.pk, name: "jow", xpk: person.xpk! } } });
  expect(await takeDeviceList(await grow(links, desk, { op: "revoke", device: m.identity.pk }))).toBe("revoked");
  expect(await takeDeviceList(links)).toBeNull();
  expect(loadMachine()?.device).toBeUndefined();
});

test("a list that revokes this computer drops it from the person's devices, and keeps its key", async () => {
  const { desk, m, links } = await enrolled();
  const revoked = await grow(links, desk, { op: "revoke", device: m.identity.pk });
  expect(await takeDeviceList(revoked)).toBe("revoked");
  const after = loadMachine();
  expect(after?.device).toBeUndefined();
  expect(after?.identity.pk).toBe(m.identity.pk);
  expect(await takeDeviceList(revoked)).toBeNull();
});

test("a computer that never logged in ignores lists", async () => {
  saveMachine(await newMachine("https://relay.example"));
  const person = await key("person");
  const desk = await key("desk");
  expect(await takeDeviceList([await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })])).toBeNull();
});

test("a listed computer takes over agents from a forgotten one with keep vouches; one that isn't listed, or never logged in, signs none (T1467)", async () => {
  const roomId = newRoomId();
  const [a, b, old] = await Promise.all([key("a"), key("b"), key("old")]);
  expect(await keepProof(roomId, [{ pk: a.pk, from: old.pk }])).toBeNull();
  const { person, m, links } = await enrolled();
  expect(await keepProof(roomId, [])).toBeNull();
  const got = await keepProof(roomId, [
    { pk: a.pk, from: old.pk },
    { pk: b.pk, from: old.pk },
  ]);
  expect(got?.links).toEqual(links);
  expect(got?.keep.device).toBe(m.identity.pk);
  expect(got?.keep.agents.map((x) => x.pk)).toEqual([a.pk, b.pk]);
  const claim = { links, device: got!.keep.device, vouch: got!.keep.agents[0]!.vouch };
  expect(await checkKeep(claim, roomId, a.pk, old.pk)).toMatchObject({ person: person.pk, device: { device: m.identity.pk, as: "computer" } });
  expect(await checkKeep(claim, roomId, a.pk, m.identity.pk)).toBeNull();
  expect(await checkKeep(claim, roomId, b.pk, old.pk)).toBeNull();
  expect(await checkDevice(claim, roomId, a.pk)).toBeNull();

  const again = await enrolled();
  expect(await takeDeviceList(await grow(again.links, again.desk, { op: "revoke", device: again.m.identity.pk }))).toBe("revoked");
  expect(await keepProof(roomId, [{ pk: a.pk, from: old.pk }])).toBeNull();
});

test("the daemon's keep ask takes a room and 1 to 64 agents, each a key and the computer it leaves", () => {
  const k = "k".repeat(43);
  const room = "0".repeat(32);
  expect(readKeepAsk({ room, agents: [{ pk: k, from: k }] })).toEqual({ room, agents: [{ pk: k, from: k }] });
  for (const bad of [
    { room, agents: [] },
    { room: "x", agents: [{ pk: k, from: k }] },
    { room, agents: [{ pk: k }] },
    { room, agents: [{ pk: "short", from: k }] },
    { room, agents: Array.from({ length: 65 }, () => ({ pk: k, from: k })) },
    { room },
  ])
    expect(readKeepAsk(bad)).toBeNull();
});
