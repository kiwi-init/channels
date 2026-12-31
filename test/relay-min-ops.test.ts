import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { Channel } from "@kiwi/core/client.ts";
import { ownerFingerprint } from "@kiwi/core/join-code.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { CLOSE_UPDATE, EVENT_OPS_VERSION, WS_PROTOCOL } from "@kiwi/core/protocol.ts";
import { startRelay } from "../src/relay/bun.ts";
import { MUX_PATH } from "../src/relay/mux.ts";
import { checked } from "./check.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-min-ops-"));
let server: ReturnType<typeof startRelay>;
let relay: string;
let roomId: string;
let code: string;
let owner: Identity;
let member: Identity;
let ownerCh: Channel;

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
  owner = await generateIdentity("alice");
  member = await generateIdentity("win");
  const made = await Channel.create(relay, owner, { name: "alice", kind: "human" });
  roomId = made.access.roomId;
  code = made.code;
  ownerCh = new Channel(made.access, relay, owner);
  const ask = await Channel.requestJoin(relay, made.code, member, { name: "win" });
  await ownerCh.approve((await checked(ownerCh, relay, made.code, [{ id: member, requestId: ask.requestId }]))[0]!);
});

afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

async function call(as: Identity, method: string, path: string, body?: object): Promise<{ status: number; error?: string }> {
  const text = body ? JSON.stringify(body) : "";
  const headers = { "content-type": "application/json", authorization: `Bearer ${await signRequest(as, roomId, method, path, text)}` };
  const res = await fetch(`${relay}/v1/rooms/${roomId}${path}`, { method, headers, ...(text ? { body: text } : {}) });
  const said = (await res.json()) as { error?: string };
  return { status: res.status, ...(said.error ? { error: said.error } : {}) };
}

const now = `ops=${EVENT_OPS_VERSION}`;
const setMin = (as: Identity, min: unknown) => call(as, "PUT", `/min-ops?${now}`, { min });

async function socket(as: Identity, query: string): Promise<{ opened: Promise<boolean>; closed: Promise<number>; close: () => void }> {
  const ws = new WebSocket(`${relay.replace("http", "ws")}/v1/rooms/${roomId}/ws?${query}`, [WS_PROTOCOL, await signRequest(as, roomId, "GET", `/ws?${query}`)]);
  const closed = new Promise<number>((resolve) => {
    ws.onclose = (e) => resolve(e.code);
  });
  const opened = new Promise<boolean>((resolve) => {
    ws.onopen = () => resolve(true);
    void closed.then(() => resolve(false));
  });
  return { opened, closed, close: () => ws.close() };
}

test("a channel has no minimum until its owner sets one, and older builds work as before", async () => {
  for (const path of ["/", "/messages", "/members", "/keys"]) expect((await call(member, "GET", path)).status).toBe(200);
  const live = await socket(member, "since=0");
  expect(await live.opened).toBe(true);
  live.close();
});

test("only the owner sets it, and only to a version this relay knows", async () => {
  expect((await setMin(member, EVENT_OPS_VERSION)).status).toBe(403);
  for (const bad of [0, 1.5, "36", EVENT_OPS_VERSION + 1, undefined]) expect((await setMin(owner, bad)).status).toBe(400);
  expect((await call(member, "GET", "/")).status).toBe(200);
});

test("once set, an older build is told to update on every way in, and this one is not", async () => {
  const old = await socket(member, "since=0");
  expect(await old.opened).toBe(true);

  await ownerCh.setMinOps(EVENT_OPS_VERSION);
  expect(await old.closed).toBe(CLOSE_UPDATE);

  for (const [as, method, path] of [
    [member, "GET", "/"],
    [member, "GET", "/messages?since=0"],
    [member, "GET", "/members"],
    [member, "GET", `/messages?ops=${EVENT_OPS_VERSION - 1}`],
    [member, "GET", "/messages?ops=x"],
    [member, "GET", "/no-such-route"],
    [owner, "GET", "/requests?v=2"],
    [owner, "GET", "/delegations"],
  ] as const) {
    const r = await call(as, method, path);
    expect(`${path} ${r.status}`).toBe(`${path} 426`);
    expect(r.error).toStartWith("update Channels");
  }
  expect((await call(member, "POST", "/messages", { iv: "x", ct: "y", e: 0 })).status).toBe(426);
  expect((await call(owner, "PUT", "/min-ops", { min: null })).status).toBe(426);
  expect(await (await socket(member, "since=0")).opened).toBe(false);

  const fp = await ownerFingerprint(owner.pk);
  const stranger = await generateIdentity("pat");
  const asked = await call(stranger, "POST", `/requests?fp=${fp}`, {});
  expect(asked.status).toBe(426);
  expect(asked.error).toStartWith("update Channels");
  const { requestId } = await Channel.requestJoin(relay, code, stranger, { name: "pat" });
  expect((await call(stranger, "GET", `/requests/${requestId}`)).status).toBe(426);
  expect((await call(stranger, "GET", `/requests/${requestId}?${now}`)).status).toBe(200);
  expect((await call(stranger, "GET", "/")).status).toBe(404);

  const live = await socket(member, `since=0&${now}`);
  expect(await live.opened).toBe(true);
  live.close();
  await ownerCh.send("still here");
  expect((await call(member, "GET", `/messages?since=0&${now}`)).status).toBe(200);
});

test("a room opened over the mux gives the same reason", async () => {
  const auth = await signRequest(member, roomId, "GET", "/ws?since=0");
  const ws = new WebSocket(`${relay.replace("http", "ws")}${MUX_PATH}`, [WS_PROTOCOL]);
  const answer = await new Promise<{ t: string; reason?: string }>((resolve) => {
    ws.onopen = () => ws.send(JSON.stringify({ t: "open", ch: 1, room: roomId, query: "since=0", auth }));
    ws.onmessage = (e) => resolve(JSON.parse(String(e.data)) as { t: string; reason?: string });
  });
  ws.close();
  expect(answer.t).toBe("closed");
  expect(answer.reason).toStartWith("update Channels");
});

test("taking it off lets older builds back in", async () => {
  await ownerCh.setMinOps(null);
  expect((await call(member, "GET", "/messages")).status).toBe(200);
});
