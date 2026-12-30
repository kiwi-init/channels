import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { accountScope } from "@kiwi/core/enroll.ts";
import { certUntil, nextLink, readDeviceList, type DeviceLink } from "@kiwi/core/devices.ts";
import { canonical, generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { createDeviceHost, type DeviceHost } from "../desktop/src/devices.ts";
import { startRelay } from "../src/relay/bun.ts";
import { devHumanAuth } from "../src/relay/human.ts";

setDefaultTimeout(30_000);

let dataDir: string;
let server: ReturnType<typeof startRelay>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-list-race-"));
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, human: devHumanAuth() });
});

afterEach(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const key = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));

interface App {
  person: Identity;
  host: DeviceHost;
  held: { device: Identity | null; links: DeviceLink[]; branches: DeviceLink[][] };
}

function app(token: string, person: Identity, device: Identity | null, links: DeviceLink[], fetchImpl?: typeof fetch): App {
  const relay = server.url.origin;
  const held: App["held"] = { device, links, branches: [] };
  const host = createDeviceHost({
    relayUrl: () => relay,
    token: async () => token,
    person: () => person,
    who: () => ({ name: "Ada", pk: person.pk, xpk: person.xpk! }),
    device: () => held.device,
    saveDevice: (d) => void (held.device = d),
    links: () => held.links,
    branches: () => held.branches,
    saveLinks: (l, b) => {
      held.links = l;
      held.branches = b;
    },
    channels: () => [],
    label: () => "desk",
    os: () => "macOS",
    wipe: () => {},
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return { host, held, person };
}

async function twoDesktops(token: string): Promise<[App, App]> {
  const person = await key("person");
  const first = app(token, person, null, []);
  await first.host.poll();
  const second = await key("second");
  const read = await readDeviceList(first.held.links);
  if (!read.ok) throw new Error(read.why);
  const adds = { op: "add", device: second.pk, dxpk: second.xpk!, label: "second", os: "Linux", as: "desktop", approve: true, until: certUntil(Date.now()) } as const;
  const links = [...first.held.links, await nextLink(read.list, first.held.device!, adds)];
  const one = app(token, person, first.held.device, links);
  await one.host.poll();
  const two = app(token, person, second, [...links]);
  await two.host.poll();
  return [one, two];
}

const box = async () => {
  const k = await key("box");
  return { pk: k.pk, xpk: k.xpk!, label: "box", os: "Linux" };
};

const sameSoFar = (a: DeviceLink[], b: DeviceLink[]) => a.slice(0, b.length).every((l, i) => canonical(l) === canonical(b[i]));

const laterList = async (a: App): Promise<DeviceLink[]> => {
  const read = await readDeviceList(a.held.links);
  if (!read.ok) throw new Error(read.why);
  return [...a.held.links, await nextLink(read.list, a.held.device!, { op: "renew", device: a.held.device!.pk, until: certUntil(Date.now()) + 1000 })];
};

const accountCall = async (name: string, by: Identity, links: DeviceLink[]) => {
  const text = JSON.stringify({ links, beside: true });
  const token = await signRequest(by, accountScope(`dev_${name}`), "PUT", "/v1/account", text);
  return fetch(`${server.url.origin}/v1/account`, { method: "PUT", headers: { "x-human-token": `dev:${name}`, authorization: `Bearer ${token}` }, body: text });
};

const revoked = async (links: DeviceLink[]) => {
  const read = await readDeviceList(links);
  return read.ok ? read.list.revoked : [];
};

test("a removal that lands beside the kept list ends up on the kept list, and nothing is left to send", async () => {
  const [one, two] = await twoDesktops("dev:beside");
  const theirs = await laterList(two);
  const meanwhile = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).endsWith("/v1/account")) expect((await accountCall("beside", two.held.device!, theirs)).status).toBeOneOf([204, 403]);
    return fetch(input, init);
  }) as typeof fetch;
  const racing = app("dev:beside", one.person, one.held.device, one.held.links, meanwhile);
  await racing.host.forget(two.held.device!.pk);
  expect(await revoked(racing.held.links)).toEqual([two.held.device!.pk]);
  expect(racing.held.links.slice(0, theirs.length)).toEqual(theirs);
  expect(racing.held.branches).toEqual([]);
  expect(await racing.host.news()).toMatchObject({ links: racing.held.links });
});

test("a list with a removal, sent to an account another app fills first, stays beside the list that app sent", async () => {
  const [one, two] = await twoDesktops("dev:filled");
  const other = await box();
  await one.host.addComputer(other);
  await two.host.poll();
  const base = one.held.links;
  const read = await readDeviceList(base);
  if (!read.ok) throw new Error(read.why);
  const removal = await laterList({ ...one, held: { ...one.held, links: [...base, await nextLink(read.list, one.held.device!, { op: "revoke", device: other.pk })] } });
  const theirs = await laterList(two);
  expect(theirs.length).toBeLessThan(removal.length);
  let first = true;
  const meanwhile = (async (input: string | URL | Request, init?: RequestInit) => {
    if (first && init?.method === "PUT" && String(input).endsWith("/v1/account")) {
      first = false;
      expect((await accountCall("empty", two.held.device!, theirs)).status).toBe(204);
    }
    return fetch(input, init);
  }) as typeof fetch;
  const late = app("dev:empty", one.person, one.held.device, removal, meanwhile);
  await late.host.list();
  expect(first).toBe(false);
  expect(late.held.links).toEqual(theirs);
  expect(late.held.branches).toEqual([removal]);
  expect(await late.host.news()).toMatchObject({ links: theirs, branches: [removal] });
});

test("two desktops that forget the same device at once both succeed", async () => {
  const [one, two] = await twoDesktops("dev:both");
  const other = await box();
  await one.host.addComputer(other);
  await two.host.poll();
  await Promise.all([one.host.forget(other.pk), two.host.forget(other.pk)]);
  await two.host.forget(other.pk);
  expect(await Promise.all([one, two].map((a) => revoked(a.held.links)))).toEqual([[other.pk], [other.pk]]);
});

test("an app learns from the relay about a removal beside the kept list, of another device and of itself", async () => {
  const [one, two] = await twoDesktops("dev:told");
  const other = await box();
  await one.host.addComputer(other);
  await two.host.poll();
  const base = two.held.links;
  const later = await laterList(two);
  expect((await accountCall("told", two.held.device!, later)).status).toBe(204);
  const without = async (pk: string) => {
    const read = await readDeviceList(base);
    if (!read.ok) throw new Error(read.why);
    return [...base, await nextLink(read.list, one.held.device!, { op: "revoke", device: pk })];
  };
  expect((await accountCall("told", one.held.device!, await without(other.pk))).status).toBe(202);
  await two.host.poll();
  expect(two.held.links).toEqual(later);
  expect(await Promise.all(two.held.branches.map(revoked))).toEqual([[other.pk]]);
  expect((await accountCall("told", one.held.device!, await without(two.held.device!.pk))).status).toBe(202);
  await two.host.poll().catch(() => null);
  expect((await two.host.news())!.removed).toMatchObject({ by: "desk" });
});

test("a relay that refuses such a removal doesn't lose it: the app still has it for its channels", async () => {
  const [one, two] = await twoDesktops("dev:older");
  const older = (async (input: string | URL | Request, init?: RequestInit) =>
    init?.method === "PUT" && String(input).endsWith("/v1/account") ? Response.json({ error: "that list doesn't extend the one kept" }, { status: 409 }) : fetch(input, init)) as typeof fetch;
  const racing = app("dev:older", one.person, one.held.device, one.held.links, older);
  await expect(racing.host.forget(two.held.device!.pk)).rejects.toThrow("doesn't extend");
  const news = await racing.host.news();
  expect(news!.links).toEqual(one.held.links);
  expect(await Promise.all((news!.branches ?? []).map(revoked))).toEqual([[two.held.device!.pk]]);
});

test("two desktops that change the list at once keep one list between them, and trying again adds what was refused", async () => {
  let refused = 0;
  for (let round = 0; round < 10; round++) {
    const [one, two] = await twoDesktops(`dev:race${round}`);
    const [x, y] = [await box(), await box()];
    const tried = await Promise.allSettled([one.host.addComputer(x), two.host.addComputer(y)]);
    refused += tried.filter((t) => t.status === "rejected").length;
    expect(tried.some((t) => t.status === "fulfilled")).toBe(true);
    const [short, long] = [one.held.links, two.held.links].sort((a, b) => a.length - b.length) as [DeviceLink[], DeviceLink[]];
    expect(sameSoFar(long, short)).toBe(true);
    await one.host.addComputer(x);
    await two.host.addComputer(y);
    await one.host.list();
    expect(one.held.links).toEqual(two.held.links);
    const read = await readDeviceList(two.held.links);
    expect(read.ok && [x.pk, y.pk].every((pk) => read.list.devices.some((d) => d.device === pk))).toBe(true);
  }
  expect(refused).toBeGreaterThan(0);
});
