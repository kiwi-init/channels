import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { certUntil, nextLink, readDeviceList, type DeviceLink } from "@kiwi/core/devices.ts";
import { canonical, generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { createDeviceHost, type DeviceHost } from "../desktop/src/devices.ts";
import { startRelay } from "../src/relay/bun.ts";
import { devHumanAuth } from "../src/relay/human.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-list-race-"));
let server: ReturnType<typeof startRelay>;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, human: devHumanAuth() });
});

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

const key = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));

interface App {
  host: DeviceHost;
  held: { device: Identity | null; links: DeviceLink[] };
}

function app(token: string, person: Identity, device: Identity | null, links: DeviceLink[]): App {
  const relay = server.url.origin;
  const held: App["held"] = { device, links };
  const host = createDeviceHost({
    relayUrl: () => relay,
    token: async () => token,
    person: () => person,
    who: () => ({ name: "Ada", pk: person.pk, xpk: person.xpk! }),
    device: () => held.device,
    saveDevice: (d) => void (held.device = d),
    links: () => held.links,
    saveLinks: (l) => void (held.links = l),
    channels: () => [],
    label: () => "desk",
    os: () => "macOS",
    wipe: () => {},
  });
  return { host, held };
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
