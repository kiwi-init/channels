import { Database } from "bun:sqlite";
import { expect, mock, setSystemTime, test } from "bun:test";
import { signRequest } from "@kiwi/core/auth.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { accountScope } from "@kiwi/core/enroll.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { FRESH_WAIT_MS } from "../src/relay/account.ts";
import { machineScope, personScope } from "../src/relay/machine.ts";

class DurableObjectStandIn {
  constructor(
    public ctx: unknown,
    public env: unknown,
  ) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: DurableObjectStandIn }));
Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });

interface Served {
  fetch(req: Request): Promise<Response>;
  serve(user: string, req: Request): Promise<Response>;
}
type Made = new (ctx: unknown, env: unknown) => Served;

async function hosted() {
  const path = "../src/relay/worker.ts";
  const { Account, MachineInbox, PersonMachines } = (await import(path)) as Record<"Account" | "MachineInbox" | "PersonMachines", Made>;
  const files = new Map<string, Database>();
  let live = new Map<string, Served>();
  const env: Record<string, unknown> = {};
  const namespace = (name: string, made: Made) => ({
    idFromName: (id: string) => `${name}:${id}`,
    get: (id: string) => {
      const file = files.get(id) ?? new Database(":memory:");
      files.set(id, file);
      const storage = {
        sql: {
          exec: (q: string, ...p: (string | number | null)[]) => {
            const rows = file.query(q).all(...p);
            return { toArray: () => rows };
          },
        },
        transactionSync: <T>(work: () => T): T => file.transaction(work)(),
        getAlarm: async () => null,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      };
      const held = live.get(id) ?? new made({ storage, getWebSockets: () => [], setWebSocketAutoResponse: () => {} }, env);
      live.set(id, held);
      return held;
    },
  });
  const accounts = namespace("account", Account);
  const machines = (env.MACHINES = namespace("machine", MachineInbox));
  const people = (env.PERSON_MACHINES = namespace("person", PersonMachines));
  return { accounts, machines, people, evict: () => void (live = new Map()) };
}

const at = Date.now();
const id = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));
const add = (d: Identity, as: "desktop" | "computer"): DeviceLinkBody => ({ op: "add", device: d.pk, dxpk: d.xpk!, label: d.name, os: "", as, approve: as === "desktop", until: certUntil(at) });

async function grow(links: DeviceLink[], signer: Identity, body: DeviceLinkBody): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return [...links, await nextLink(read.list, signer, body, at)];
}

async function request(by: Identity, scope: string, method: string, path: string, body?: unknown): Promise<Request> {
  const text = body === undefined ? "" : JSON.stringify(body);
  return new Request(`https://relay.test${path}`, { method, headers: { authorization: `Bearer ${await signRequest(by, scope, method, path, text)}` }, ...(text ? { body: text } : {}) });
}

test("the hosted relay keeps a removal beside the list, for the account and its computers, also after a restart", async () => {
  const { accounts, machines, people, evict } = await hosted();
  const [person, desk, laptop, box] = (await Promise.all(["person", "desk", "laptop", "box"].map(id))) as [Identity, Identity, Identity, Identity];
  let base = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "", as: "desktop" }, at)];
  base = await grow(await grow(base, desk, add(laptop, "desktop")), desk, add(box, "computer"));
  const kept = await grow(base, laptop, { op: "renew", device: laptop.pk, until: certUntil(at) + 1 });
  const removal = await grow(base, desk, { op: "revoke", device: laptop.pk });

  const account = async (by: Identity, method: string, body?: unknown) => accounts.get(accounts.idFromName("ada")).serve("ada", await request(by, accountScope("ada"), method, "/v1/account", body));
  const path = `/v1/machine/${box.pk}`;
  const machine = async (by: Identity, method: string, body?: unknown) => machines.get(machines.idFromName(box.pk)).fetch(await request(by, machineScope(box.pk), method, path, body));
  const listed = async (by: Identity) => people.get(people.idFromName(person.pk)).fetch(await request(by, personScope(person.pk), "GET", `/v1/person/${person.pk}/machines`));
  const reach = async (by: Identity) => [(await machine(by, "GET")).status, (await listed(by)).status];

  expect((await account(desk, "PUT", { links: base })).status).toBe(204);
  expect((await machine(box, "PUT", { links: base })).status).toBe(204);
  expect((await account(laptop, "PUT", { links: kept })).status).toBe(204);
  expect(await reach(laptop)).toEqual([200, 200]);
  expect((await account(desk, "PUT", { links: removal, beside: true })).status).toBe(202);
  for (const again of [false, true]) {
    if (again) evict();
    expect(await (await account(desk, "GET")).json()).toMatchObject({ links: kept, branches: [removal] });
    expect(await reach(laptop)).toEqual([403, 403]);
    expect(await reach(desk)).toEqual([200, 200]);
  }
});

test("a start-over that completes on the hosted relay clears the lists beside the kept one, also after a restart", async () => {
  const { accounts, evict } = await hosted();
  const [person, desk, laptop, next, tower] = (await Promise.all(["person", "desk", "laptop", "next", "tower"].map(id))) as [Identity, Identity, Identity, Identity, Identity];
  const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "", as: "desktop" }, at)];
  const base = await grow(root, desk, add(laptop, "desktop"));
  const kept = await grow(base, laptop, { op: "renew", device: laptop.pk, until: certUntil(at) + 1 });
  const removal = await grow(base, desk, { op: "revoke", device: laptop.pk });
  const ask = async (by: Identity, method: string, path: string, body?: unknown) => accounts.get(accounts.idFromName("bea")).serve("bea", await request(by, accountScope("bea"), method, path, body));
  expect((await ask(laptop, "PUT", "/v1/account", { links: kept })).status).toBe(204);
  expect((await ask(desk, "PUT", "/v1/account", { links: removal, beside: true })).status).toBe(202);
  const link = await rootLink(next, { pk: tower.pk, xpk: tower.xpk!, label: "tower", os: "", as: "desktop" });
  expect((await ask(tower, "POST", "/v1/account/fresh", { links: [link] })).status).toBe(202);
  expect(await (await ask(desk, "GET", "/v1/account")).json()).toMatchObject({ links: kept, branches: [removal] });
  try {
    setSystemTime(Date.now() + FRESH_WAIT_MS + 1000);
    expect(await (await ask(tower, "GET", "/v1/account")).json()).toEqual({ user: "bea", links: [link] });
    evict();
    expect(await (await ask(tower, "GET", "/v1/account")).json()).toEqual({ user: "bea", links: [link] });
  } finally {
    setSystemTime();
  }
});
