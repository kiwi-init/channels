import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { Channel } from "@kiwi/core/client.ts";
import { blobId } from "@kiwi/core/crypto.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { githubHumanAuth } from "../src/relay/human.ts";
import { LEASE_BATCH, PeopleBook, type Lease, type LeaseAsk, type Plan } from "../src/relay/people.ts";
import { OPEN_POLICY, Policy, type RelayPolicy } from "../src/relay/policy.ts";
import { Directory, RoomDb, RoomStore, type SqlParam } from "../src/relay/room.ts";
import { leaseNow, leaseTake, leaseWant, storeBlob } from "../src/relay/room/messages.ts";
import { utcDay } from "../src/relay/room/limits.ts";

setDefaultTimeout(30_000);

const MSG_CHARS = "CASE WHEN typeof(ct) = 'blob' THEN (LENGTH(ct) * 4 + 2) / 3 ELSE LENGTH(ct) END";
const CLIENT = "Iv23liBlobLimits";
const PEOPLE: Record<string, number> = { alice: 1, bob: 2 };

const github = (async (_input: string | URL | Request, init?: RequestInit) => {
  const login = /^ghu_([a-z]+)_0+$/.exec((JSON.parse(String(init?.body ?? "{}")) as { access_token?: string }).access_token ?? "")?.[1];
  const id = login ? PEOPLE[login] : undefined;
  return id ? Response.json({ app: { client_id: CLIENT }, user: { id, login, name: null, email: null } }) : new Response("not found", { status: 404 });
}) as typeof fetch;
const human = githubHumanAuth({ clientId: CLIENT, clientSecret: "secret" }, github)!;
const token = (login: string) => `ghu_${login}_${"0".repeat(24)}`;

const dirs: string[] = [];
const servers: ReturnType<typeof startRelay>[] = [];
afterAll(() => {
  for (const s of servers) s.stop(true);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function relayWith(policy: Partial<RelayPolicy> = {}, signedIn = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "kiwi-blob-limits-"));
  dirs.push(dataDir);
  const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: { ...OPEN_POLICY, ...policy }, ...(signedIn ? { human } : {}) });
  servers.push(server);
  return { relay: server.url.origin, dataDir };
}

async function channelOn(relay: string, login?: string) {
  const owner = await generateIdentity(login ?? "boss");
  const made = login ? await Channel.create(relay, owner, { name: login, kind: "human" }, [], undefined, token(login)) : await Channel.create(relay, owner, { name: "boss" });
  return { roomId: made.access.roomId, owner, ch: new Channel(made.access, relay, owner) };
}

function setPlan(dataDir: string, user: string, plan: Plan, blocked = false) {
  const db = new Database(join(dataDir, "people.sqlite"));
  new PeopleBook({ run: (q, ...p) => void db.query(q).run(...p), all: <T>(q: string, ...p: (string | number | null)[]) => db.query(q).all(...p) as T[] }).setPerson(user, { plan, blocked });
  db.close();
}

async function putBlob(relay: string, roomId: string, who: Identity, size: number) {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  const id = await blobId(bytes);
  const auth = await signRequest(who, roomId, "PUT", `/blobs/${id}`, "");
  const res = await fetch(`${relay}/v1/rooms/${roomId}/blobs/${id}`, { method: "PUT", headers: { authorization: `Bearer ${auth}` }, body: bytes });
  const body = (await res.json().catch(() => ({}))) as { error?: string; tag?: string };
  return { status: res.status, id, error: body.error ?? "", tag: body.tag ?? "" };
}

async function putSnapshot(relay: string, roomId: string, who: Identity, n: number, size: number) {
  const body = JSON.stringify({ snapshot: { n, e: 0, iv: "A".repeat(16), ct: "x".repeat(size), hash: "h".repeat(43), sig: "s".repeat(86) } });
  const auth = await signRequest(who, roomId, "PUT", "/snapshot", body);
  return (await fetch(`${relay}/v1/rooms/${roomId}/snapshot`, { method: "PUT", headers: { "content-type": "application/json", authorization: `Bearer ${auth}` }, body })).status;
}

function room(dataDir: string, roomId: string) {
  const db = new Database(join(dataDir, `${roomId}.sqlite`), { readonly: true });
  const get = <T>(q: string): T => db.query(q).get() as T;
  const blobs = get<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'blobs'").n > 0;
  const snap = (db.query("SELECT v FROM meta WHERE k = 'snapshot'").get() as { v: string } | null)?.v ?? null;
  const usage = (db.query("SELECT v FROM meta WHERE k = 'usage'").get() as { v: string } | null)?.v ?? null;
  const out = {
    seqs: (db.query("SELECT seq FROM msgs ORDER BY seq").all() as { seq: number }[]).map((r) => r.seq),
    blobIds: blobs ? (db.query("SELECT id FROM blobs ORDER BY at").all() as { id: string }[]).map((r) => r.id) : [],
    blobBytes: blobs ? get<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM blobs").n : 0,
    snapshot: snap ? (JSON.parse(snap) as { ct: string }).ct.length : 0,
    msgBytes: get<{ n: number }>(`SELECT COALESCE(SUM(${MSG_CHARS}), 0) AS n FROM msgs`).n,
    bytes: usage ? (JSON.parse(usage) as { bytes: number }).bytes : 0,
  };
  db.close();
  return out;
}

describe("an image upload at the channel's byte cap", () => {
  test("one that fits only by dropping messages is refused, and every message, the snapshot and every image stay", async () => {
    const cap = 6000;
    const { relay, dataDir } = relayWith({ bytesPerChannel: cap });
    const { roomId, owner, ch } = await channelOn(relay);
    for (let i = 0; i < 6; i++) await ch.send(`m${i} ${"x".repeat(300)}`);
    expect((await putBlob(relay, roomId, owner, 1000)).status).toBe(200);
    expect(await putSnapshot(relay, roomId, owner, 6, 100)).toBe(200);

    const before = room(dataDir, roomId);
    expect(before.bytes).toBe(before.msgBytes + before.blobBytes + before.snapshot);
    const refused = await putBlob(relay, roomId, owner, cap - before.bytes + before.blobBytes + 100);
    expect(refused.status).toBe(413);
    expect(refused.tag).toBe("TooLarge");
    expect(refused.error).toContain("full");
    expect(room(dataDir, roomId)).toEqual(before);
  });

  test("one that fits by dropping older images keeps every message and drops only the images it needs", async () => {
    const cap = 6000;
    const { relay, dataDir } = relayWith({ bytesPerChannel: cap });
    const { roomId, owner, ch } = await channelOn(relay);
    for (let i = 0; i < 6; i++) await ch.send(`m${i} ${"x".repeat(300)}`);
    const older = await putBlob(relay, roomId, owner, 1000);
    expect(older.status).toBe(200);

    const before = room(dataDir, roomId);
    const newer = await putBlob(relay, roomId, owner, cap - before.bytes + 100);
    expect(newer.status).toBe(200);
    const after = room(dataDir, roomId);
    expect(after.seqs).toEqual(before.seqs);
    expect(after.blobIds).toEqual([newer.id]);
    expect(after.bytes).toBe(after.msgBytes + after.blobBytes + after.snapshot);
    expect(after.bytes).toBeLessThanOrEqual(cap);
  });

  test("a message send still makes room by dropping the oldest messages", async () => {
    const cap = 6000;
    const { relay, dataDir } = relayWith({ bytesPerChannel: cap });
    const { ch } = await channelOn(relay);
    for (let i = 0; i < 6; i++) await ch.send(`m${i} ${"x".repeat(300)}`);
    const seq = await ch.send(`big ${"y".repeat(3000)}`);
    const after = room(dataDir, ch.roomId);
    expect(after.seqs.at(-1)).toBe(seq);
    expect(after.seqs.length).toBeLessThan(6);
    expect(after.bytes).toBe(after.msgBytes + after.blobBytes + after.snapshot);
    expect(after.bytes).toBeLessThanOrEqual(cap);
  });
});

describe("an image upload and the owner's lease", () => {
  test("a blocked owner refuses the upload with the same text a send gets, in a room with no message today", async () => {
    const { relay, dataDir } = relayWith({ personMessagesPerDay: 100 }, true);
    const { roomId, owner, ch } = await channelOn(relay, "bob");
    setPlan(dataDir, "github_2", "free", true);

    const up = await putBlob(relay, roomId, owner, 512);
    expect(up.status).toBe(403);
    expect(up.tag).toBe("Forbidden");
    const said = await ch.send("hi").then(
      () => "",
      (e: Error) => e.message,
    );
    expect(said).toContain(up.error);
    expect(room(dataDir, roomId).blobIds).toEqual([]);
  });

  test("an owner over the day's messages refuses the upload in a second, quiet room", async () => {
    const { relay } = relayWith({ personMessagesPerDay: 1 }, true);
    const busy = await channelOn(relay, "alice");
    const quiet = await channelOn(relay, "alice");
    await busy.ch.send("the day's one message");

    const up = await putBlob(relay, quiet.roomId, quiet.owner, 512);
    expect(up.status).toBe(429);
    expect(up.tag).toBe("TooMany");
    const said = await quiet.ch.send("one too many").then(
      () => "",
      (e: Error) => e.message,
    );
    expect(said).toContain(up.error);
  });
});

describe("an upload while the owner's first lease decision is outstanding", () => {
  function leaseRoom() {
    const mem = new Database(":memory:");
    const db = new RoomDb({ run: (q, ...p) => void mem.query(q).run(...p), all: <T>(q: string, ...p: SqlParam[]) => mem.query(q).all(...p) as T[] }, "d".repeat(32));
    db.init();
    db.set("owner_pk", "owner");
    db.set("owner_xpk", "owner-x");
    db.set("owner_sig", "sig");
    db.set("epoch", 0);
    db.set("owner_user", "github_2");
    return { mem, db };
  }

  function heldDirectory() {
    let asked = 0;
    const asks: { user: string; ask: LeaseAsk }[] = [];
    let answer!: (lease: Lease) => void;
    const held = new Promise<Lease>((res) => (answer = res));
    const directory = {
      list: async () => [],
      reserve: async () => true,
      release: async () => {},
      person: async () => ({ plan: "free" as const, blocked: false }),
      seen: async () => {},
      lease: async (user: string, ask: LeaseAsk) => {
        asked++;
        asks.push({ user, ask });
        return held;
      },
    };
    return { directory, asks, asked: () => asked, answer: (lease: Lease) => answer(lease) };
  }

  type People = ReturnType<typeof heldDirectory>["directory"];

  const roomLayer = (db: RoomDb, directory: People) =>
    Layer.mergeAll(Layer.succeed(RoomStore, db), Layer.succeed(Policy, { ...OPEN_POLICY, personMessagesPerDay: 100 }), Layer.succeed(Directory, directory));

  const upload = (db: RoomDb, directory: People, bytes: Uint8Array<ArrayBuffer>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* leaseNow;
        yield* storeBlob(yield* Effect.promise(() => blobId(bytes)), bytes, "owner");
      }).pipe(Effect.provide(roomLayer(db, directory))),
    );

  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
  };

  test("the second upload waits for the first decision, so a denial stores nothing", async () => {
    const { mem, db } = leaseRoom();
    const people = heldDirectory();
    const one = crypto.getRandomValues(new Uint8Array(600));
    const two = crypto.getRandomValues(new Uint8Array(700));

    const first = upload(db, people.directory, one);
    await until(() => people.asked() === 1);
    const second = upload(db, people.directory, two);
    const early = await Promise.race([
      second.then(
        () => "settled",
        () => "settled",
      ),
      Bun.sleep(200).then(() => "waiting"),
    ]);
    expect(early).toBe("waiting");

    people.answer({ grant: 0, plan: "free", limit: 100, remaining: 0, blocked: true });
    const done = await Promise.allSettled([first, second]);
    expect(done.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    for (const r of done) expect(String((r as PromiseRejectedResult).reason)).toContain("blocked");
    expect(people.asked()).toBe(1);
    expect(db.blob(await blobId(one))).toBeNull();
    expect(db.blob(await blobId(two))).toBeNull();
    expect(db.storedBytes()).toBe(0);
    mem.close();
  });

  test("a grant lets both through, still with one ask", async () => {
    const { mem, db } = leaseRoom();
    const people = heldDirectory();
    const one = crypto.getRandomValues(new Uint8Array(600));
    const two = crypto.getRandomValues(new Uint8Array(700));

    const first = upload(db, people.directory, one);
    await until(() => people.asked() === 1);
    const second = upload(db, people.directory, two);
    people.answer({ grant: LEASE_BATCH, plan: "free", limit: 100, remaining: 100, blocked: false });

    const done = await Promise.allSettled([first, second]);
    expect(done.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(people.asked()).toBe(1);
    expect(db.blob(await blobId(one))?.length).toBe(600);
    expect(db.blob(await blobId(two))?.length).toBe(700);
    mem.close();
  });

  test("an upload while a socket send's lookup is outstanding stores nothing, whatever that lookup answers", async () => {
    const { mem, db } = leaseRoom();
    const people = heldDirectory();
    const bytes = crypto.getRandomValues(new Uint8Array(600));

    const want = await Effect.runPromise(leaseWant.pipe(Effect.provide(roomLayer(db, people.directory))));
    const { user, ask } = want.lease!;
    const socketLookup = people.directory.lease(user, ask);
    await until(() => people.asked() === 1);

    const refused = await upload(db, people.directory, bytes).then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(refused).toContain("allowance");
    expect(db.blob(await blobId(bytes))).toBeNull();
    expect(db.storedBytes()).toBe(0);

    people.answer({ grant: 0, plan: "free", limit: 100, remaining: 0, blocked: true });
    await Effect.runPromise(leaseTake(await socketLookup, ask.day).pipe(Effect.provide(roomLayer(db, people.directory))));
    expect(db.blob(await blobId(bytes))).toBeNull();
    expect(db.storedBytes()).toBe(0);
    expect(people.asks.map((a) => a.user)).toEqual(["github_2"]);
    mem.close();
  });

  test("a lease row from before this change, with credit to spare, counts as decided: the upload stores without a lookup", async () => {
    const { mem, db } = leaseRoom();
    const people = heldDirectory();
    const bytes = crypto.getRandomValues(new Uint8Array(600));
    db.set("person_lease", JSON.stringify({ day: utcDay(Date.now()), granted: LEASE_BATCH * 2, over: false, blocked: false, limit: 100, asked: 0 }));

    await upload(db, people.directory, bytes);
    expect(db.blob(await blobId(bytes))?.length).toBe(600);
    expect(people.asked()).toBe(0);
    mem.close();
  });

  test("a lease row from before this change with no grant stays protected: the upload waits for a decision and stores nothing on a denial", async () => {
    const { mem, db } = leaseRoom();
    const people = heldDirectory();
    const bytes = crypto.getRandomValues(new Uint8Array(600));
    db.set("person_lease", JSON.stringify({ day: utcDay(Date.now()), granted: 0, over: false, blocked: false, limit: null, asked: 0 }));

    const pending = upload(db, people.directory, bytes);
    await until(() => people.asked() === 1);
    const early = await Promise.race([
      pending.then(
        () => "settled",
        () => "settled",
      ),
      Bun.sleep(200).then(() => "waiting"),
    ]);
    expect(early).toBe("waiting");
    expect(db.blob(await blobId(bytes))).toBeNull();

    people.answer({ grant: 0, plan: "free", limit: 100, remaining: 0, blocked: true });
    const refused = await pending.then(
      () => "",
      (e: unknown) => String(e),
    );
    expect(refused).toContain("blocked");
    expect(db.blob(await blobId(bytes))).toBeNull();
    expect(db.storedBytes()).toBe(0);
    mem.close();
  });

  test("a lookup that throws leaves a cold upload refused with storage intact, and it stores once the directory recovers and grants credit", async () => {
    const { mem, db } = leaseRoom();
    let broken = true;
    let asked = 0;
    const directory = {
      list: async () => [],
      reserve: async () => true,
      release: async () => {},
      person: async () => ({ plan: "free" as const, blocked: false }),
      seen: async () => {},
      lease: async () => {
        asked++;
        if (broken) throw new Error("the owner's store is out of reach");
        return { grant: LEASE_BATCH, plan: "free" as const, limit: 100, remaining: 100, blocked: false };
      },
    };
    const bytes = crypto.getRandomValues(new Uint8Array(600));

    const cold = await upload(db, directory, bytes).then(
      () => null,
      (e: unknown) => e as { _tag?: string; retryAfter?: number },
    );
    expect(cold).toMatchObject({ _tag: "TooMany", retryAfter: 2 });
    expect(asked).toBe(1);
    expect(db.blob(await blobId(bytes))).toBeNull();
    expect(db.storedBytes()).toBe(0);

    broken = false;
    await Bun.sleep(2_100);
    await upload(db, directory, bytes);
    expect(asked).toBe(2);
    expect(db.blob(await blobId(bytes))?.length).toBe(600);
    mem.close();
  });
});
