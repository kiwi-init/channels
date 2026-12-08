import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { Channel } from "@kiwi/core/client.ts";
import { blobId } from "@kiwi/core/crypto.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { startRelay } from "../src/relay/bun.ts";
import { githubHumanAuth } from "../src/relay/human.ts";
import { PeopleBook, type Plan } from "../src/relay/people.ts";
import { OPEN_POLICY, type RelayPolicy } from "../src/relay/policy.ts";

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
