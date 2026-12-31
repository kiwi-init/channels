import { mintInvite } from "@kiwi/core/invite.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { cutReason } from "@kiwi/core/client/members.ts";
import { describeEvent } from "@kiwi/core/format.ts";
import { certUntil, claimDevice, mergeLists, newestLists, nextLink, readDeviceList, rootLink, vouchKeep, type DeviceLink, type DeviceList } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { Keyring } from "../desktop/src/keyring.ts";
import { fromWire, toWire } from "../desktop/src/wire.ts";
import { claimComputer } from "@kiwi/core/person.ts";
import { memoryBudget } from "./check.ts";
import { joinPerson, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-device-claims-"));
let server: ReturnType<typeof startRelay>;
let relay: string;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const device = async (name: string) => withExchangeKey(await generateIdentity(name));

async function grow(links: DeviceLink[], signer: Identity, body: Parameters<typeof nextLink>[2], at = Date.now()): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return [...links, await nextLink(read.list, signer, body, at)];
}

async function listOf(links: DeviceLink[]): Promise<DeviceList> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return read.list;
}

async function listWithPhone(person: Identity): Promise<{ links: DeviceLink[]; desk: Identity; phone: Identity }> {
  const desk = await device("desk");
  const phone = await device("phone");
  const root = await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" });
  const links = await grow([root], desk, { op: "add", device: phone.pk, dxpk: phone.xpk!, label: "phone", os: "iOS", as: "phone", approve: false, until: certUntil(Date.now()) });
  return { links, desk, phone };
}

async function ask(s: OwnerSetup, phone: Identity, links: DeviceLink[], name: string, agent = false) {
  const id = await generateIdentity(name);
  const invite = agent ? { invite: await mintInvite(s.owner, s.roomId) } : {};
  const { requestId } = await Channel.requestJoin(relay, s.code, id, { name }, { device: await claimDevice(phone, links, s.roomId, id.pk), ...invite });
  return { id, requestId };
}

async function letThrough(s: OwnerSetup, joiner: { id: Identity; requestId: string }) {
  await s.ownerCh.autoApprove(s.person.pk);
  await Channel.joinStatus(relay, s.code, joiner.id, joiner.requestId);
  return s.ownerCh.autoApprove(s.person.pk);
}

describe("a person's other devices join as them (T634)", () => {
  test("the owner's phone joins on its own, as the owner's person without the owner key", async () => {
    const s = await setupChannel(relay);
    const { links, phone } = await listWithPhone(s.person);
    const joiner = await ask(s, phone, links, "owner");
    const req = (await s.ownerCh.requests({ person: s.person.pk })).find((r) => r.id === joiner.requestId);
    expect(req).toMatchObject({ kind: "human", device: { person: s.person.pk, label: "phone", as: "phone", own: true, joinsOnItsOwn: true, handle: "owner" } });

    const approved = await letThrough(s, joiner);
    expect(approved).toHaveLength(1);
    const member = (await s.ownerCh.members()).find((m) => m.pk === joiner.id.pk);
    expect(member).toMatchObject({ name: "owner-2", kind: "human", owner: false, person: s.person.pk, device: { label: "phone", as: "phone" }, addsAgents: true, answersDecisions: true });
    expect(member?.sponsor).toMatchObject({ user: s.person.pk, handle: "owner" });
    expect((await Channel.joinStatus(relay, s.code, joiner.id, joiner.requestId)).status).toBe("approved");
    await s.ownerCh.close();
  });

  test("the owner's phone joins on its own in a channel the app made, whose owner record has no person key", async () => {
    const s = await setupChannel(relay, { personInRecord: false });
    const { links, phone } = await listWithPhone(s.person);
    const joiner = await ask(s, phone, links, "owner");
    const req = (await s.ownerCh.requests({ person: s.person.pk })).find((r) => r.id === joiner.requestId);
    expect(req).toMatchObject({ kind: "human", device: { person: s.person.pk, own: true, joinsOnItsOwn: true, handle: "owner" } });

    expect(await letThrough(s, joiner)).toHaveLength(1);
    const member = (await s.ownerCh.members()).find((m) => m.pk === joiner.id.pk);
    expect(member).toMatchObject({ name: "owner-2", kind: "human", owner: false, person: s.person.pk, device: { as: "phone" }, addsAgents: true, answersDecisions: true });
    expect(member?.sponsor).toMatchObject({ user: s.person.pk, handle: "owner" });
    await s.ownerCh.close();
  });

  test("a member's phone joins on its own, with no more than that member may do", async () => {
    const s = await setupChannel(relay);
    const bobsPerson = await generateIdentity("bobs-person");
    const bob = await joinPerson(s, "bob", bobsPerson, { scopes: ["post"], answersDecisions: true });
    const { links, phone } = await listWithPhone(bobsPerson);
    const joiner = await ask(s, phone, links, "bob");

    expect((await letThrough(s, joiner)).map((m) => m.name)).toEqual(["bob-2"]);
    const member = (await s.ownerCh.members()).find((m) => m.pk === joiner.id.pk);
    expect(member).toMatchObject({ kind: "human", person: bobsPerson.pk, device: { as: "phone" }, answersDecisions: true, scopes: bob.member.scopes });
    expect(member?.addsAgents).toBeUndefined();
    await s.ownerCh.close();
  });

  test("a stranger's device waits for a person", async () => {
    const s = await setupChannel(relay);
    const stranger = await generateIdentity("stranger");
    const { links, phone } = await listWithPhone(stranger);
    const joiner = await ask(s, phone, links, "stranger");

    expect(await letThrough(s, joiner)).toEqual([]);
    const req = (await s.ownerCh.requests({ person: s.person.pk })).find((r) => r.id === joiner.requestId);
    expect(req).toMatchObject({ kind: "human", device: { person: stranger.pk, own: false, joinsOnItsOwn: false } });
    expect(req?.device?.handle).toBeUndefined();
    await s.ownerCh.close();
  });

  test("a revoked or expired device carries no claim, and waits", async () => {
    const s = await setupChannel(relay);
    const { links, desk, phone } = await listWithPhone(s.person);
    const revoked = await grow(links, desk, { op: "revoke", device: phone.pk });
    const gone = await ask(s, phone, revoked, "lost-phone");
    const late = await device("late");
    const then = Date.now() - 100 * 86_400_000;
    const stale = await grow(links, desk, { op: "add", device: late.pk, dxpk: late.xpk!, label: "late", os: "iOS", as: "phone", approve: false, until: certUntil(then) }, then);
    const expired = await ask(s, late, stale, "late-phone");

    expect(await letThrough(s, gone)).toEqual([]);
    const reqs = await s.ownerCh.requests({ person: s.person.pk });
    for (const id of [gone.requestId, expired.requestId]) expect(reqs.find((r) => r.id === id)?.device).toBeUndefined();
    await s.ownerCh.close();
  });

  test("a vouch for another member key doesn't carry over", async () => {
    const s = await setupChannel(relay);
    const { links, phone } = await listWithPhone(s.person);
    const id = await generateIdentity("swapped");
    const claim = await claimDevice(phone, links, s.roomId, (await generateIdentity("other")).pk);
    const { requestId } = await Channel.requestJoin(relay, s.code, id, { name: "swapped" }, { device: claim });
    expect((await s.ownerCh.requests({ person: s.person.pk })).find((r) => r.id === requestId)?.device).toBeUndefined();
    await s.ownerCh.close();
  });
});

async function gone(s: OwnerSetup): Promise<Map<string, string | undefined>> {
  const events = (await s.ownerCh.history(0)).messages.flatMap((m) => (m.kind === "event" && m.ev?.op === "member.gone" ? [m.ev] : []));
  return new Map(events.map((e) => [e.member, e.why]));
}

describe("a revoked device is cut out, and the newest list decides (T641)", () => {
  test("the owner removes a revoked phone and a revoked computer's agents, in one rotation", async () => {
    const s = await setupChannel(relay);
    const { links, desk, phone } = await listWithPhone(s.person);
    const box = await device("box");
    const all = await grow(links, desk, { op: "add", device: box.pk, dxpk: box.xpk!, label: "box", os: "Linux", as: "computer", approve: false, until: certUntil(Date.now()) });
    const onPhone = await ask(s, phone, all, "owner");
    expect(await letThrough(s, onPhone)).toHaveLength(1);
    const agent = await ask(s, box, all, "builder", true);
    expect(await letThrough(s, agent)).toHaveLength(1);
    const members = await s.ownerCh.members();
    expect(members.find((m) => m.pk === onPhone.id.pk)?.device).toEqual({ pk: phone.pk, label: "phone", as: "phone" });
    expect(members.find((m) => m.pk === agent.id.pk)?.from?.pk).toBe(box.pk);

    const stranger = await generateIdentity("stranger");
    const theirs = await device("their-desk");
    let fake = [await rootLink(stranger, { pk: theirs.pk, xpk: theirs.xpk!, label: "desk", os: "macOS", as: "desktop" })];
    fake = await grow(fake, theirs, { op: "add", device: phone.pk, dxpk: phone.xpk!, label: "phone", os: "iOS", as: "phone", approve: false, until: certUntil(Date.now()) });
    fake = await grow(fake, theirs, { op: "revoke", device: phone.pk });
    expect(await s.ownerCh.cutDevices(await listOf(fake))).toEqual([]);

    const epoch = s.ownerCh.access.epoch;
    const revoked = await grow(await grow(all, desk, { op: "revoke", device: phone.pk }), desk, { op: "revoke", device: box.pk });
    expect((await s.ownerCh.cutDevices(await listOf(revoked))).map((m) => m.name).sort()).toEqual(["builder", "owner-2"]);
    expect(s.ownerCh.access.epoch).toBe(epoch + 1);
    const why = await gone(s);
    expect(why.get("owner-2")).toBe('their phone "phone" was forgotten from their devices');
    expect(why.get("builder")).toMatch(/^builder's computer "box" was forgotten from .+'s devices$/);
    const line = (await s.ownerCh.history(0)).messages.find((m) => m.ev?.op === "member.gone" && m.ev.member === "builder");
    expect(line && describeEvent(line)).toMatch(/^removed builder's key \S{8}: builder's computer "box" was forgotten from .+'s devices$/);
    expect(line && describeEvent({ ...line, ev: { op: "member.gone", member: "builder", pk: agent.id.pk } })).toBe(`removed builder's key ${agent.id.pk.slice(0, 8)}`);
    const active = (await s.ownerCh.members()).filter((m) => m.active).map((m) => m.pk);
    expect(active).not.toContain(onPhone.id.pk);
    expect(active).not.toContain(agent.id.pk);
    expect(await s.ownerCh.cutDevices(await listOf(revoked))).toEqual([]);
    expect(s.ownerCh.access.epoch).toBe(epoch + 1);
    await s.ownerCh.close();
  });

  test("a claim made before a revoke waits, and one made before a renewal joins", async () => {
    const s = await setupChannel(relay);
    const { links, desk, phone } = await listWithPhone(s.person);
    const stolen = await ask(s, phone, links, "owner");
    const late = await device("late");
    const then = Date.now() - 100 * 86_400_000;
    const stale = await grow(links, desk, { op: "add", device: late.pk, dxpk: late.xpk!, label: "late", os: "iOS", as: "phone", approve: false, until: certUntil(then) }, then);
    const lapsed = await ask(s, late, stale, "late-phone");
    const newer = await grow(await grow(stale, desk, { op: "revoke", device: phone.pk }), desk, { op: "renew", device: late.pk, until: certUntil(Date.now()) });
    const lists = new Map([[s.person.pk, await listOf(newer)]]);

    const reqs = await s.ownerCh.requests({ person: s.person.pk, lists });
    expect(reqs.find((r) => r.id === stolen.requestId)?.device).toBeUndefined();
    expect(reqs.find((r) => r.id === lapsed.requestId)?.device).toMatchObject({ pk: late.pk, joinsOnItsOwn: true });
    await s.ownerCh.autoApprove(s.person.pk, [], null, lists);
    await Channel.joinStatus(relay, s.code, lapsed.id, lapsed.requestId);
    expect((await s.ownerCh.autoApprove(s.person.pk, [], null, lists)).map((m) => m.name)).toEqual(["owner-2"]);
    await s.ownerCh.close();
  });
});

describe("forgetting a computer keeps the agents the person's current computer vouches for (T1467)", () => {
  test("a keep from a listed computer moves the agent to it; a keep from a desktop, another person or the forgotten computer, for another key or another computer, or a seat proof doesn't, and no keep cuts as before", async () => {
    const s = await setupChannel(relay);
    const { links, desk } = await listWithPhone(s.person);
    const add = (d: Identity, label: string) => ({ op: "add" as const, device: d.pk, dxpk: d.xpk!, label, os: "macOS", as: "computer" as const, approve: false, until: certUntil(Date.now()) });
    const old = await device("old-mac");
    const mac = await device("mac");
    const all = await grow(await grow(links, desk, add(old, "old-mac")), desk, add(mac, "mac"));
    const joined: Record<string, Identity> = {};
    for (const name of ["tortoise", "lost", "via-desk", "via-bob", "via-old", "swapped", "elsewhere", "seat-proof"]) {
      const a = await ask(s, old, all, name, true);
      expect(await letThrough(s, a)).toHaveLength(1);
      joined[name] = a.id;
    }
    const bob = await listWithPhone(await generateIdentity("bob"));
    const bobMac = await device("bob-mac");
    const bobs = await grow(bob.links, bob.desk, add(bobMac, "bob-mac"));
    const pk = (name: string) => joined[name]!.pk;
    const keeps = {
      [pk("tortoise")]: await vouchKeep(mac, all, s.roomId, pk("tortoise"), old.pk),
      [pk("via-desk")]: await vouchKeep(desk, all, s.roomId, pk("via-desk"), old.pk),
      [pk("via-bob")]: await vouchKeep(bobMac, bobs, s.roomId, pk("via-bob"), old.pk),
      [pk("via-old")]: await vouchKeep(old, all, s.roomId, pk("via-old"), old.pk),
      [pk("swapped")]: await vouchKeep(mac, all, s.roomId, pk("tortoise"), old.pk),
      [pk("elsewhere")]: await vouchKeep(mac, all, s.roomId, pk("elsewhere"), mac.pk),
      [pk("seat-proof")]: await claimDevice(mac, all, s.roomId, pk("seat-proof")),
    };

    const epoch = s.ownerCh.access.epoch;
    const forgot = await listOf(await grow(all, desk, { op: "revoke", device: old.pk }));
    expect((await s.ownerCh.cutDevices(forgot, keeps)).map((m) => m.name).sort()).toEqual(["elsewhere", "lost", "seat-proof", "swapped", "via-bob", "via-desk", "via-old"]);
    expect(s.ownerCh.access.epoch).toBe(epoch + 1);
    const tortoise = (await s.ownerCh.members()).find((m) => m.pk === pk("tortoise"))!;
    expect(tortoise).toMatchObject({ active: true, kind: "agent", from: { pk: mac.pk, label: "mac" }, sponsor: { user: s.person.pk } });
    expect(cutReason(tortoise, forgot)).toBeNull();
    expect(await s.ownerCh.cutDevices(forgot, keeps)).toEqual([]);
    expect((await s.ownerCh.history(0)).messages.some((m) => m.ev?.op === "member.gone" && m.ev.member === "tortoise")).toBe(false);

    const both = await listOf(await grow(await grow(all, desk, { op: "revoke", device: old.pk }), desk, { op: "revoke", device: mac.pk }));
    expect((await s.ownerCh.cutDevices(both, keeps)).map((m) => m.name)).toEqual(["tortoise"]);
    await s.ownerCh.close();
  });
});

describe("a member's list posted into the channel cuts their forgotten phone (T1006)", () => {
  test("bob's desktop posts the revoke, and the owner reads it from the log and cuts bob's phone", async () => {
    const s = await setupChannel(relay);
    const bobsPerson = await generateIdentity("bobs-person");
    const bob = await joinPerson(s, "bob", bobsPerson, { scopes: ["post"] });
    const { links, desk, phone } = await listWithPhone(bobsPerson);
    const joiner = await ask(s, phone, links, "bob");
    expect((await letThrough(s, joiner)).map((m) => m.name)).toEqual(["bob-2"]);

    const revoked = await grow(links, desk, { op: "revoke", device: phone.pk });
    await bob.ch.send("updated their list of devices", { kind: "event", ev: { op: "devices", links: revoked } });
    const posted = (await s.ownerCh.history(0)).messages.flatMap((m) => (m.kind === "event" && m.ev?.op === "devices" ? [m.ev.links] : []));
    const lists = await newestLists(posted);
    expect(lists.get(bobsPerson.pk)?.revoked).toEqual([phone.pk]);
    expect((await s.ownerCh.cutDevices(lists.get(bobsPerson.pk)!)).map((m) => m.name)).toEqual(["bob-2"]);
    expect((await s.ownerCh.members()).find((m) => m.pk === joiner.id.pk)?.active).toBe(false);
    await s.ownerCh.close();
  });
});

describe("the owner's app lets nobody in on its own against a list it heard", () => {
  test("a device removed on a list beside the longest one waits, and so does a paused computer, however the page passes the lists", async () => {
    const s = await setupChannel(relay);
    const { links, desk, phone } = await listWithPhone(s.person);
    const laptop = await device("laptop");
    const box = await pairComputer(s.person, "box");
    const until = certUntil(Date.now());
    const both = await grow(await grow(links, desk, { op: "add", device: laptop.pk, dxpk: laptop.xpk!, label: "laptop", os: "", as: "desktop", approve: true, until }), desk, {
      op: "add",
      device: box.machine.pk,
      dxpk: box.machine.xpk!,
      label: "box",
      os: "",
      as: "computer",
      approve: false,
      until,
    });
    const longest = await grow(await grow(await grow(both, laptop, { op: "renew", device: laptop.pk, until: until + 1 }), laptop, { op: "revoke", device: box.machine.pk }), laptop, {
      op: "renew",
      device: laptop.pk,
      until: until + 2,
    });
    const removal = await grow(both, desk, { op: "revoke", device: laptop.pk });
    const lists = await mergeLists([longest, removal].map((l) => ({ links: l, branches: [] })));
    const stolen = await ask(s, laptop, longest, "laptop-seat");
    const good = await ask(s, phone, both, "phone-seat");
    const agent = await generateIdentity("builder");
    const { requestId } = await Channel.requestJoin(
      relay,
      s.code,
      agent,
      { name: "builder" },
      { computer: await claimComputer(box.machine, box.cert, s.roomId, agent.pk), invite: await mintInvite(s.owner, s.roomId) },
    );

    const seat = { label: "general", idName: s.owner.name, pk: s.owner.pk, sk: s.owner.sk, xpk: s.owner.xpk!, xsk: s.owner.xsk!, code: s.code, roomId: s.roomId, access: s.access };
    const nothing = async () => {};
    const ring = new Keyring({
      relay: () => relay,
      seats: () => [seat],
      save: nothing,
      access: nothing,
      forget: nothing,
      settle: async () => false,
      prove: async () => null,
      githubToken: async () => null,
      person: () => s.person.pk,
      mine: () => [box.machine.pk],
      budget: memoryBudget(),
    });
    const wired = fromWire(JSON.parse(JSON.stringify(toWire([s.person.pk, [], null, lists])))) as unknown[];
    const pass = () => ring.callRaw(s.code, "autoApprove", wired) as Promise<{ pk: string }[]>;
    await pass();
    for (const j of [stolen, good, { id: agent, requestId }]) await Channel.joinStatus(relay, s.code, j.id, j.requestId);
    expect((await pass()).map((m) => m.pk)).toEqual([good.id.pk]);
    expect((await pass()).map((m) => m.pk)).toEqual([]);
    ring.stopAll();
    await s.ownerCh.close();
  });
});

describe("an automatic cut says why (T2623, #2540)", () => {
  const list = (over: Partial<DeviceList> = {}): DeviceList => ({ person: "harry", version: 3, head: "head", devices: [], revoked: ["mac"], revokes: [], ...over });
  const dudu = { name: "dudu", from: { pk: "mac", label: "MacBook-Pro-de-Davi" }, sponsor: { user: "harry", name: "Harry", handle: "harry" } };

  test("an agent from a forgotten computer, and a forgotten phone, each get a reason", () => {
    expect(cutReason(dudu, list())).toBe(`dudu's computer "MacBook-Pro-de-Davi" was forgotten from @harry's devices`);
    expect(cutReason({ name: "harry-2", person: "harry", device: { pk: "mac", label: "iPhone", as: "phone" } }, list())).toBe(`their phone "iPhone" was forgotten from their devices`);
    expect(cutReason({ ...dudu, sponsor: { user: "harry", name: "Harry" } }, list())).toBe(`dudu's computer "MacBook-Pro-de-Davi" was forgotten from Harry's devices`);
  });

  test("nobody is cut without a reason: another person's agent, a computer not revoked, a phone of someone else", () => {
    expect(cutReason({ ...dudu, sponsor: { user: "maya", name: "Maya" } }, list())).toBeNull();
    expect(cutReason(dudu, list({ revoked: [] }))).toBeNull();
    expect(cutReason({ name: "maya-2", person: "maya", device: { pk: "mac", label: "iPhone", as: "phone" } }, list())).toBeNull();
    expect(cutReason({ name: "plain" }, list())).toBeNull();
  });
});
