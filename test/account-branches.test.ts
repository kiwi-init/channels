import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { accountScope, askToEnroll } from "@kiwi/core/enroll.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { devHumanAuth } from "../src/relay/human.ts";
import { machineScope, personScope } from "../src/relay/machine.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-account-branches-"));
let server: ReturnType<typeof startRelay>;
let users = 0;

const start = () => startRelay({ port: 0, hostname: "127.0.0.1", dataDir, human: devHumanAuth() });
beforeAll(() => {
  server = start();
});
afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const at = Date.now();
const id = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));
const add = (d: Identity): DeviceLinkBody => ({ op: "add", device: d.pk, dxpk: d.xpk!, label: d.name, os: "", as: "desktop", approve: true, until: certUntil(at) });
const computer = (d: Identity): DeviceLinkBody => ({ op: "add", device: d.pk, dxpk: d.xpk!, label: d.name, os: "", as: "computer", approve: false, until: certUntil(at) });
const renew = (d: Identity, more = 1): DeviceLinkBody => ({ op: "renew", device: d.pk, until: certUntil(at) + more });
const revoke = (d: Identity): DeviceLinkBody => ({ op: "revoke", device: d.pk });

async function grow(links: DeviceLink[], ...steps: [Identity, DeviceLinkBody][]): Promise<DeviceLink[]> {
  let out = links;
  for (const [signer, body] of steps) {
    const read = await readDeviceList(out);
    if (!read.ok) throw new Error(read.why);
    out = [...out, await nextLink(read.list, signer, body, at)];
  }
  return out;
}

async function account(extra: number) {
  const name = `branches${++users}`;
  const [person, desk, laptop, ...others] = await Promise.all(["person", "desk", "laptop", ...Array.from({ length: extra }, (_, i) => `other ${i}`)].map(id));
  const root = [await rootLink(person!, { pk: desk!.pk, xpk: desk!.xpk!, label: "desk", os: "", as: "desktop" }, at)];
  const base = await grow(root, [desk!, add(laptop!)], ...others.map((x): [Identity, DeviceLinkBody] => [laptop!, add(x)]));
  const route = async (by: Identity, method: string, path: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const token = await signRequest(by, accountScope(`dev_${name}`), method, path, text);
    return fetch(`${server.url.origin}${path}`, { method, headers: { "x-human-token": `dev:${name}`, authorization: `Bearer ${token}` }, ...(text ? { body: text } : {}) });
  };
  const call = (by: Identity, links: DeviceLink[]) => route(by, "PUT", "/v1/account", { links, beside: true });
  const read = async () => (await (await fetch(`${server.url.origin}/v1/account`, { headers: { "x-human-token": `dev:${name}` } })).json()) as { links: DeviceLink[]; branches?: DeviceLink[][] };
  const kept = await grow(base, [laptop!, renew(laptop!)]);
  expect((await call(laptop!, kept)).status).toBe(204);
  return { person: person!, desk: desk!, laptop: laptop!, others, base, kept, call, route, read };
}

async function signed(by: Identity, scope: string, method: string, path: string, body?: unknown): Promise<Response> {
  const text = body === undefined ? "" : JSON.stringify(body);
  const token = await signRequest(by, scope, method, path, text);
  return fetch(`${server.url.origin}${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(text ? { body: text } : {}) });
}

describe("a removal on a list that branches off", () => {
  test("is passed on beside the kept list, which stays as it was, also after a restart", async () => {
    const { desk, laptop, base, kept, call, read } = await account(0);
    const removal = await grow(base, [desk, revoke(laptop)]);
    expect((await call(desk, removal)).status).toBe(202);
    expect((await call(desk, removal)).status).toBe(202);
    expect(await read()).toMatchObject({ links: kept, branches: [removal] });
    server.stop(true);
    server = start();
    expect(await read()).toMatchObject({ links: kept, branches: [removal] });
  });

  test("cuts the removed device off, and the kept list still grows for the others", async () => {
    const { desk, laptop, base, kept, call, read } = await account(0);
    await call(desk, await grow(base, [desk, revoke(laptop)]));
    expect((await call(laptop, await grow(kept, [laptop, renew(laptop, 5)]))).status).toBe(403);
    const next = await grow(kept, [desk, revoke(laptop)]);
    expect((await call(desk, next)).status).toBe(204);
    expect((await read()).links).toEqual(next);
  });

  test("by a device the kept list removed is refused, but the person key's is passed on", async () => {
    const { person, desk, laptop, others, base, kept, call, read } = await account(1);
    expect((await call(laptop, await grow(kept, [laptop, revoke(desk)]))).status).toBe(204);
    expect((await call(desk, await grow(base, [desk, revoke(others[0]!)]))).status).toBe(403);
    const removal = await grow(base, [person, revoke(laptop)]);
    expect((await call(person, removal)).status).toBe(202);
    expect((await read()).branches).toEqual([removal]);
    expect((await call(laptop, await grow(kept, [laptop, revoke(desk)], [laptop, renew(laptop, 5)]))).status).toBe(403);
  });

  test("still gets through after one device sent all the branches it can, itself and with approvers it added", async () => {
    const { desk, laptop, others, base, call, read } = await account(18);
    const sent: number[] = [];
    for (const x of others.slice(0, 6)) sent.push((await call(laptop, await grow(base, [laptop, revoke(x)]))).status);
    expect(sent).toEqual([202, 202, 202, 202, 409, 409]);
    for (const [i, x] of others.slice(6).entries()) await call(x, await grow(base, [x, revoke(others[6 + ((i + 1) % 12)]!)]));
    const removal = await grow(base, [desk, revoke(laptop)]);
    expect((await call(desk, removal)).status).toBe(202);
    const { branches } = await read();
    expect(branches!.length).toBeLessThanOrEqual(16);
    expect(branches).toContainEqual(removal);
  });
});

test("an app that doesn't know about such lists is told its change isn't in, and its next refresh and try end on the kept list", async () => {
  const { desk, laptop, base, kept, call, route, read } = await account(0);
  let held = base;
  const publish = async (links: DeviceLink[]) => {
    const { status } = await route(desk, "PUT", "/v1/account", { links });
    if (status < 300) held = links;
    return status;
  };
  const refresh = async () => {
    const { links } = await read();
    if (links.length > held.length) held = links;
  };
  const removal = await grow(base, [desk, revoke(laptop)]);
  expect(removal.length).toBe(kept.length);
  expect([await publish(removal), await publish(removal)]).toEqual([409, 409]);
  await refresh();
  expect(held).toEqual(kept);
  expect(await read()).toMatchObject({ links: kept, branches: [removal] });
  expect((await call(laptop, await grow(kept, [laptop, renew(laptop, 5)]))).status).toBe(403);
  const again = await grow(held, [desk, revoke(laptop)]);
  expect(await publish(again)).toBe(204);
  await refresh();
  expect([held, (await read()).links]).toEqual([again, again]);
});

describe("what a removed device added after the lists parted", () => {
  test("can't change the list or answer for the person, until a device that still counts removes the one that added it", async () => {
    const { desk, laptop, base, kept, call, route } = await account(0);
    const [late, asking] = await Promise.all([id("late"), id("asking")]);
    const grown = await grow(kept, [laptop, add(late)]);
    expect((await call(laptop, grown)).status).toBe(204);
    expect((await call(late, await grow(grown, [late, renew(late, 5)]))).status).toBe(204);
    const { ask } = await askToEnroll(asking, { label: "asking", os: "", as: "desktop" });
    expect((await route(asking, "POST", "/v1/account/ask", { ask })).status).toBe(202);
    expect((await route(late, "GET", "/v1/account/ask")).status).toBe(200);

    expect((await call(desk, await grow(base, [desk, revoke(laptop)]))).status).toBe(202);
    const now = await grow(grown, [late, renew(late, 5)]);
    expect((await call(late, await grow(now, [late, revoke(desk)]))).status).toBe(403);
    expect((await route(late, "GET", "/v1/account/ask")).status).toBe(403);
    expect((await route(desk, "GET", "/v1/account/ask")).status).toBe(200);

    const settled = await grow(now, [desk, revoke(laptop)]);
    expect((await call(desk, settled)).status).toBe(204);
    expect((await route(late, "GET", "/v1/account/ask")).status).toBe(200);
  });

  test("can't send a list of its own either, with a key the relay never saw", async () => {
    const { desk, laptop, base, call, read } = await account(0);
    const removal = await grow(base, [desk, revoke(laptop)]);
    expect((await call(desk, removal)).status).toBe(202);
    const unseen = await id("unseen");
    expect((await call(unseen, await grow(base, [laptop, add(unseen)], [unseen, revoke(desk)]))).status).toBe(403);
    expect((await read()).branches).toEqual([removal]);
  });
});

test("two devices that remove each other both wait for the person key, and neither loses its inbox for good", async () => {
  const { person, desk, laptop, others, base, kept, call, route } = await account(1);
  expect((await call(desk, await grow(base, [desk, revoke(others[0]!)]))).status).toBe(202);
  const against = await grow(base, [laptop, revoke(desk)]);
  const back = await grow(base, [desk, revoke(laptop)]);
  expect((await call(person, against)).status).toBe(202);
  expect((await call(person, back)).status).toBe(202);
  expect((await call(laptop, await grow(kept, [laptop, renew(laptop, 5)]))).status).toBe(403);
  expect((await call(desk, await grow(kept, [desk, renew(desk, 5)]))).status).toBe(403);
  expect((await signed(laptop, machineScope(laptop.pk), "GET", `/v1/machine/${laptop.pk}`)).status).toBe(403);
  const settled = await grow(kept, [person, revoke(laptop)]);
  expect((await call(person, settled)).status).toBe(204);
  expect((await route(laptop, "GET", "/v1/account/ask")).status).toBe(403);
});

test("a device removed on a branch no longer reaches the person's computers", async () => {
  const { person, desk, laptop, kept, call } = await account(0);
  const box = await id("box");
  const listed = await grow(kept, [desk, computer(box)]);
  expect((await call(desk, listed)).status).toBe(204);
  expect((await signed(box, machineScope(box.pk), "PUT", `/v1/machine/${box.pk}`, { links: listed })).status).toBe(204);
  const reach = async (by: Identity) => [
    (await signed(by, machineScope(box.pk), "GET", `/v1/machine/${box.pk}`)).status,
    (await signed(by, machineScope(box.pk), "POST", `/v1/machine/${box.pk}/inbox`, { box: "sealed" })).status,
    (await signed(by, personScope(person.pk), "GET", `/v1/person/${person.pk}/machines`)).status,
  ];
  expect(await reach(laptop)).toEqual([200, 202, 200]);
  const grown = await grow(listed, [laptop, renew(laptop, 9)]);
  expect((await call(laptop, grown)).status).toBe(204);
  expect((await call(desk, await grow(listed, [desk, revoke(laptop)]))).status).toBe(202);
  expect(await reach(laptop)).toEqual([403, 403, 403]);
  expect(await reach(desk)).toEqual([200, 202, 200]);
  expect((await call(desk, await grow(grown, [desk, renew(desk, 9)]))).status).toBe(204);
  expect(await reach(laptop)).toEqual([403, 403, 403]);
  server.stop(true);
  server = start();
  expect(await reach(laptop)).toEqual([403, 403, 403]);
  expect((await signed(laptop, machineScope(box.pk), "DELETE", `/v1/machine/${box.pk}`)).status).toBe(403);
});

test("that holds for a computer that registers later, and no other account can undo it", async () => {
  const { person, desk, laptop, base, kept, call } = await account(0);
  expect((await call(desk, await grow(base, [desk, revoke(laptop)]))).status).toBe(202);
  const box = await id("box");
  const listed = await grow(kept, [desk, computer(box)]);
  expect((await call(desk, listed)).status).toBe(204);
  expect((await signed(box, machineScope(box.pk), "PUT", `/v1/machine/${box.pk}`, { links: listed })).status).toBe(204);
  const ask = async (by: Identity) => (await signed(by, machineScope(box.pk), "GET", `/v1/machine/${box.pk}`)).status;
  expect([await ask(laptop), await ask(desk)]).toEqual([403, 200]);

  const settled = await grow(listed, [desk, revoke(laptop)]);
  expect((await call(desk, settled)).status).toBe(204);
  const longer = await grow(listed, [laptop, revoke(desk)], [laptop, renew(laptop, 4)], [laptop, renew(laptop, 5)]);
  const text = JSON.stringify({ links: longer });
  const own = `elsewhere${++users}`;
  const token = await signRequest(laptop, accountScope(`dev_${own}`), "PUT", "/v1/account", text);
  const elsewhere = await fetch(`${server.url.origin}/v1/account`, { method: "PUT", headers: { "x-human-token": `dev:${own}`, authorization: `Bearer ${token}` }, body: text });
  expect(elsewhere.status).toBe(204);
  const machines = async (by: Identity) => (await signed(by, personScope(person.pk), "GET", `/v1/person/${person.pk}/machines`)).status;
  expect([await machines(laptop), await machines(desk)]).toEqual([403, 200]);
  expect([await ask(laptop), await ask(desk)]).toEqual([403, 200]);
});

test("an account that is behind doesn't overrule a newer list its person's computer already has", async () => {
  const { person, desk, laptop, kept, call } = await account(0);
  const [box, tablet] = await Promise.all([id("box"), id("second desk")]);
  const listed = await grow(kept, [desk, computer(box)]);
  expect((await call(desk, listed)).status).toBe(204);
  expect((await signed(box, machineScope(box.pk), "PUT", `/v1/machine/${box.pk}`, { links: listed })).status).toBe(204);
  const later = await grow(listed, [desk, revoke(laptop)], [desk, add(tablet)]);
  const text = JSON.stringify({ links: later });
  const own = `elsewhere${++users}`;
  const token = await signRequest(desk, accountScope(`dev_${own}`), "PUT", "/v1/account", text);
  const moved = await fetch(`${server.url.origin}/v1/account`, { method: "PUT", headers: { "x-human-token": `dev:${own}`, authorization: `Bearer ${token}` }, body: text });
  expect(moved.status).toBe(204);
  const reach = async (by: Identity) => [
    (await signed(by, machineScope(box.pk), "GET", `/v1/machine/${box.pk}`)).status,
    (await signed(by, personScope(person.pk), "GET", `/v1/person/${person.pk}/machines`)).status,
  ];
  expect(await reach(laptop)).toEqual([403, 403]);
  expect(await reach(tablet)).toEqual([200, 200]);
  expect(await reach(desk)).toEqual([200, 200]);
});

test("a computer removed on a branch loses its inbox", async () => {
  const { desk, laptop, kept, call } = await account(0);
  const box = await id("box");
  const listed = await grow(kept, [desk, computer(box)]);
  await call(desk, listed);
  const register = () => signed(box, machineScope(box.pk), "PUT", `/v1/machine/${box.pk}`, { links: listed });
  expect((await register()).status).toBe(204);
  await call(laptop, await grow(listed, [laptop, renew(laptop, 9)]));
  expect((await call(desk, await grow(listed, [desk, revoke(box)]))).status).toBe(202);
  expect((await register()).status).toBe(403);
});

test("a start-over that waits is dropped when the person key removes a device on a branch", async () => {
  const { person, laptop, base, call, route } = await account(0);
  const [fresh, desktop] = await Promise.all([id("fresh"), id("desktop")]);
  const link = await rootLink(fresh, { pk: desktop.pk, xpk: desktop.xpk!, label: "new", os: "", as: "desktop" });
  const waiting = async () => ((await (await route(person, "GET", "/v1/account/fresh")).json()) as { fresh: unknown }).fresh;
  expect((await route(desktop, "POST", "/v1/account/fresh", { links: [link] })).status).toBe(202);
  expect(await waiting()).not.toBeNull();
  expect((await call(person, await grow(base, [person, revoke(laptop)]))).status).toBe(202);
  expect(await waiting()).toBeNull();
});

test("a branch that removes nothing new is refused, and so is another person's list", async () => {
  const { desk, base, call, read } = await account(0);
  expect((await call(desk, await grow(base, [desk, renew(desk)]))).status).toBe(409);
  const [someone, theirs] = await Promise.all([id("someone"), id("theirs")]);
  const other = [await rootLink(someone, { pk: theirs.pk, xpk: theirs.xpk!, label: "x", os: "", as: "desktop" }, at)];
  expect((await call(theirs, other)).status).toBe(409);
  expect((await read()).branches).toBeUndefined();
});
