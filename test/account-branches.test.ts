import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { accountScope } from "@kiwi/core/enroll.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { devHumanAuth } from "../src/relay/human.ts";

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
  const call = async (by: Identity, links: DeviceLink[]) => {
    const text = JSON.stringify({ links });
    const token = await signRequest(by, accountScope(`dev_${name}`), "PUT", "/v1/account", text);
    return fetch(`${server.url.origin}/v1/account`, { method: "PUT", headers: { "x-human-token": `dev:${name}`, authorization: `Bearer ${token}` }, body: text });
  };
  const read = async () => (await (await fetch(`${server.url.origin}/v1/account`, { headers: { "x-human-token": `dev:${name}` } })).json()) as { links: DeviceLink[]; branches?: DeviceLink[][] };
  const kept = await grow(base, [laptop!, renew(laptop!)]);
  expect((await call(laptop!, kept)).status).toBe(204);
  return { person: person!, desk: desk!, laptop: laptop!, others, base, kept, call, read };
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

test("a branch that removes nothing new is refused, and so is another person's list", async () => {
  const { desk, base, call, read } = await account(0);
  expect((await call(desk, await grow(base, [desk, renew(desk)]))).status).toBe(409);
  const [someone, theirs] = await Promise.all([id("someone"), id("theirs")]);
  const other = [await rootLink(someone, { pk: theirs.pk, xpk: theirs.xpk!, label: "x", os: "", as: "desktop" }, at)];
  expect((await call(theirs, other)).status).toBe(409);
  expect((await read()).branches).toBeUndefined();
});
