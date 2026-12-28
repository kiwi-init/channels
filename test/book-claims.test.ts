import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, mock, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { bookClient, bookReaders, sealBook } from "@kiwi/core/book.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceList } from "@kiwi/core/devices.ts";
import { accountScope } from "@kiwi/core/enroll.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { devHumanAuth } from "../src/relay/human.ts";

setDefaultTimeout(30_000);

class DurableObjectStandIn {
  constructor(
    public ctx: unknown,
    public env: unknown,
  ) {}
}
mock.module("cloudflare:workers", () => ({ DurableObject: DurableObjectStandIn }));
Object.assign(globalThis, { WebSocketRequestResponsePair: class {} });

interface Relay {
  account(user: string, req: Request): Promise<Response>;
  book: typeof fetch;
  deploy(change: "first" | "forgets the notes" | "nothing"): Promise<void>;
  peopleAway?(away: boolean): void;
  stop(): void;
}

const URL_OF = "https://relay.test";
const WEEK = 7 * 86_400_000 + 1;

async function bunRelay(): Promise<Relay> {
  const dataDir = mkdtempSync(join(tmpdir(), "kiwi-book-claims-"));
  const start = () => startRelay({ port: 0, hostname: "127.0.0.1", dataDir, human: devHumanAuth() });
  let server = start();
  const send = async (req: Request): Promise<Response> => {
    const body = await req.text();
    return fetch(server.url.origin + new URL(req.url).pathname, { method: req.method, headers: req.headers, ...(body ? { body } : {}) });
  };
  return {
    account: (user, req) => {
      req.headers.set("x-human-token", user.replace("dev_", "dev:"));
      return send(req);
    },
    book: Object.assign(async (i: Parameters<typeof fetch>[0], o?: RequestInit) => send(new Request(String(i), o)), { preconnect: fetch.preconnect }),
    deploy: async (change) => {
      server.stop(true);
      if (change !== "nothing") {
        const db = new Database(join(dataDir, "people.sqlite"));
        db.run(change === "first" ? "DROP TABLE account_notes" : "DELETE FROM account_notes");
        if (change === "first") db.run("DROP TABLE book_claims");
        db.close();
      }
      server = start();
    },
    stop: () => {
      server.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

interface Objects {
  fetch(req: Request): Promise<Response>;
  serve(user: string, req: Request): Promise<Response>;
  claim(c: unknown): Promise<void>;
}
type ObjectClass = new (ctx: unknown, env: unknown) => Objects;

async function workerRelay(): Promise<Relay> {
  const path = "../src/relay/worker.ts";
  const worker = (await import(path)) as { Account: ObjectClass; PersonMachines: ObjectClass };
  const files = new Map<string, Database>();
  let live = new Map<string, Objects>();
  let away = false;
  const env = {
    PERSON_MACHINES: {
      idFromName: (n: string) => n,
      get: (n: string) => ({
        claim: async (c: unknown) => {
          if (away) throw new Error("away");
          await object(worker.PersonMachines, "person", n).claim(c);
        },
      }),
    },
    MACHINES: { idFromName: (n: string) => n, get: () => ({ revoke: async () => {}, takeList: async () => {} }) },
  };
  function object(of: ObjectClass, kind: string, name: string): Objects {
    const id = `${kind}:${name}`;
    const db = files.get(id) ?? new Database(":memory:");
    files.set(id, db);
    const made =
      live.get(id) ??
      new of(
        {
          storage: {
            sql: {
              exec: (q: string, ...p: string[]) => {
                const rows = db.query(q).all(...p);
                return { toArray: () => rows };
              },
            },
            transactionSync: (f: () => unknown) => db.transaction(f)(),
            setAlarm: async () => {},
            deleteAlarm: async () => {},
          },
        },
        env,
      );
    live.set(id, made);
    return made;
  }
  return {
    account: (user, req) => object(worker.Account, "account", user).serve(user, req),
    book: Object.assign(
      async (i: Parameters<typeof fetch>[0], o?: RequestInit) => {
        const req = new Request(String(i), o);
        return object(worker.PersonMachines, "person", new URL(req.url).pathname.split("/")[3]!).fetch(req);
      },
      { preconnect: fetch.preconnect },
    ),
    deploy: async (change) => {
      live = new Map();
      if (change === "nothing") return;
      for (const [id, db] of files) {
        if (id.startsWith("account:")) db.run(change === "first" ? "DROP TABLE note" : "DELETE FROM note");
        else if (change === "first") db.run("DROP TABLE book_claims");
      }
    },
    peopleAway: (a) => void (away = a),
    stop: () => {},
  };
}

const key = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));

async function listOf(links: DeviceLink[]): Promise<DeviceList> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return read.list;
}

type Body = Parameters<typeof nextLink>[2];
const adding = (d: Identity, as: "desktop" | "phone"): Body => ({ op: "add", device: d.pk, dxpk: d.xpk!, label: d.name, os: "Linux", as, approve: as === "desktop", until: certUntil(Date.now()) });
const extend = async (links: DeviceLink[], signer: Identity, ...bodies: Body[]): Promise<DeviceLink[]> => {
  let out = links;
  for (const b of bodies) out = [...out, await nextLink(await listOf(out), signer, b)];
  return out;
};

async function removedLaptop() {
  const [person, desk, phone, laptop] = await Promise.all([key("Jow"), key("desk"), key("phone"), key("laptop")]);
  const root = await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "studio", os: "macOS", as: "desktop" });
  const before = await extend([root], desk, adding(phone, "phone"), adding(laptop, "desktop"));
  const real = await extend(before, desk, { op: "revoke", device: laptop.pk });
  const branch = await extend(before, laptop, { op: "revoke", device: desk.pk }, { op: "revoke", device: phone.pk });
  return { person, desk, phone, laptop, before, real, branch };
}

let users = 0;
const newUser = (): string => `dev_claim${++users}`;

const kinds = { bun: bunRelay, worker: workerRelay };
const running: Relay[] = [];
afterEach(() => setSystemTime());
afterAll(() => running.forEach((r) => r.stop()));

for (const [name, start] of Object.entries(kinds)) {
  describe(`the account's list decides about the channel book (${name})`, () => {
    let at = Date.now();
    const fresh = async () => {
      const relay = await start();
      running.push(relay);
      const ask = async (user: string, signer: Identity, method: string, path: string, body?: unknown): Promise<number> => {
        const text = body === undefined ? "" : JSON.stringify(body);
        const authorization = `Bearer ${await signRequest(signer, accountScope(user), method, path, text)}`;
        return (await relay.account(user, new Request(URL_OF + path, { method, headers: { authorization, "content-type": "application/json" }, ...(text ? { body: text } : {}) }))).status;
      };
      return {
        relay,
        ask,
        publish: (user: string, signer: Identity, links: DeviceLink[]) => ask(user, signer, "PUT", "/v1/account", { links }),
        visit: (user: string, signer: Identity) => ask(user, signer, "GET", "/v1/account"),
        write: async (writer: Identity, person: string, links: DeviceLink[]): Promise<string> =>
          bookClient(URL_OF, writer, person, relay.book)
            .put(links, ++at, await sealBook(writer, person, bookReaders(await listOf(links)), [], at))
            .then(String, (e: Error) => /\d{3}/.exec(e.message)![0]),
        reads: (reader: Identity, person: string): Promise<string[] | string> =>
          bookClient(URL_OF, reader, person, relay.book)
            .slots()
            .then(
              (s) => (s ?? []).map((x) => x.device),
              (e: Error) => /\d{3}/.exec(e.message)![0],
            ),
      };
    };

    test("a removed computer can't be the first to write the book, with or without an account of its own", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      expect(await r.publish(newUser(), h.desk, h.real)).toBe(204);
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("409");
      expect(await r.publish(newUser(), h.laptop, h.branch)).toBe(204);
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("409");
      expect(await r.write(h.laptop, h.person.pk, h.before)).toBe("403");
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
      expect(await r.reads(h.phone, h.person.pk)).toEqual([h.desk.pk]);
    });

    test("one that is quicker after the deploy loses the book at the real account's next request, and only its slot goes", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      const real = newUser();
      expect(await r.publish(real, h.desk, h.real)).toBe(204);
      expect(await r.write(h.desk, h.person.pk, h.before)).toBe("true");
      await r.relay.deploy("first");
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("409");
      expect(await r.publish(newUser(), h.laptop, h.branch)).toBe(204);
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("true");
      expect(await r.reads(h.phone, h.person.pk)).toBe("403");
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("409");
      expect(await r.visit(real, h.desk)).toBe(200);
      expect(await r.reads(h.phone, h.person.pk)).toEqual([]);
      expect(await r.reads(h.laptop, h.person.pk)).toBe("403");
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
      expect(await r.reads(h.phone, h.person.pk)).toEqual([h.desk.pk]);
    });

    test("two accounts from before the deploy with different lists: neither counts", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      const [real, other] = [newUser(), newUser()];
      await r.publish(real, h.desk, h.real);
      await r.publish(other, h.laptop, h.branch);
      await r.relay.deploy("first");
      await r.visit(real, h.desk);
      await r.visit(other, h.laptop);
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("409");
      expect(await r.reads(h.phone, h.person.pk)).toEqual([h.desk.pk]);
    });

    test("a person who moves to another account keeps their book, also after removing a device there", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      await r.publish(newUser(), h.desk, h.before);
      expect(await r.write(h.desk, h.person.pk, h.before)).toBe("true");
      const moved = newUser();
      expect(await r.publish(moved, h.desk, h.before)).toBe(204);
      expect(await r.publish(moved, h.desk, h.real)).toBe(204);
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("409");
      expect(await r.reads(h.phone, h.person.pk)).toEqual([h.desk.pk]);
    });

    test("an account from before the deploy that starts over isn't one from before for its new person", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      const old = await removedLaptop();
      const [real, other] = [newUser(), newUser()];
      await r.publish(real, h.desk, h.real);
      await r.publish(other, old.desk, old.real);
      await r.relay.deploy("first");
      const [desk, person] = [await key("desk"), h.person];
      const root = await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "other", os: "Linux", as: "desktop" });
      expect(await r.ask(other, desk, "POST", "/v1/account/fresh", { links: [root] })).toBe(202);
      setSystemTime(Date.now() + WEEK);
      at = Date.now();
      expect(await r.visit(other, desk)).toBe(200);
      expect(await r.write(desk, person.pk, [root])).toBe("true");
      await r.visit(real, h.desk);
      expect(await r.write(desk, person.pk, [root])).toBe("409");
      expect(await r.write(h.desk, person.pk, h.real)).toBe("true");
    });

    test("a plain restart keeps who counts and gives no new marks", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      const [real, other] = [newUser(), newUser()];
      await r.publish(real, h.desk, h.real);
      await r.relay.deploy("first");
      expect(await r.publish(other, h.laptop, h.branch)).toBe(204);
      await r.relay.deploy("nothing");
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("true");
      expect(await r.visit(other, h.laptop)).toBe(200);
      expect(await r.visit(real, h.desk)).toBe(200);
      await r.relay.deploy("nothing");
      expect(await r.write(h.laptop, h.person.pk, h.branch)).toBe("409");
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
    });

    test("a first deploy and a plain restart both keep the book and its slots", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      const real = newUser();
      await r.publish(real, h.desk, h.before);
      expect(await r.write(h.desk, h.person.pk, h.before)).toBe("true");
      expect(await r.write(h.laptop, h.person.pk, h.before)).toBe("true");
      const both = [h.desk.pk, h.laptop.pk].toSorted();
      const slots = async () => [...(await r.reads(h.phone, h.person.pk))].toSorted();
      await r.relay.deploy("first");
      expect(await slots()).toEqual(both);
      expect(await r.visit(real, h.desk)).toBe(200);
      await r.relay.deploy("nothing");
      expect(await slots()).toEqual(both);
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
      expect(await slots()).toEqual([h.desk.pk]);
    });

    test("the mark for an account from before the deploy is given once, not again at a later start", async () => {
      const r = await fresh();
      const h = await removedLaptop();
      const [real, other] = [newUser(), newUser()];
      await r.publish(other, h.laptop, h.branch);
      await r.relay.deploy("forgets the notes");
      await r.publish(real, h.desk, h.real);
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("409");
      await r.relay.deploy("first");
      await r.visit(real, h.desk);
      expect(await r.write(h.desk, h.person.pk, h.real)).toBe("true");
    });
  });
}

test("an account answers when the person's record is away, and tells it at the next request", async () => {
  const relay = await workerRelay();
  const h = await removedLaptop();
  const user = newUser();
  const text = JSON.stringify({ links: h.real });
  const put = async () =>
    relay.account(
      user,
      new Request(`${URL_OF}/v1/account`, { method: "PUT", headers: { authorization: `Bearer ${await signRequest(h.desk, accountScope(user), "PUT", "/v1/account", text)}` }, body: text }),
    );
  const branch = async (at: number) =>
    bookClient(URL_OF, h.laptop, h.person.pk, relay.book)
      .put(h.branch, at, await sealBook(h.laptop, h.person.pk, bookReaders(await listOf(h.branch)), [], at))
      .then(String, (e: Error) => e.message);
  relay.peopleAway!(true);
  expect((await put()).status).toBe(204);
  expect(await branch(1)).toBe("true");
  relay.peopleAway!(false);
  expect((await put()).status).toBe(204);
  expect(await branch(2)).toContain("409");
});
