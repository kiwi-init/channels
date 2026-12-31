import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { openRows, packEnvelope, reopenRows } from "@kiwi/core/cache-row.ts";
import { Channel, eachLive, fetchRelay, Relay, type Live } from "@kiwi/core/client.ts";
import { seal } from "@kiwi/core/crypto.ts";
import { generateIdentity, sign } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION, WS_PROTOCOL, type Envelope } from "@kiwi/core/protocol.ts";
import { runAgent } from "../src/agent.ts";
import { startRelay } from "../src/relay/bun.ts";

const KEY = "A".repeat(43);
const ROOM = "d".repeat(32);

const HALF = "\ud800";
const mended = structuredClone;
let spy: { mockRestore(): void } | null = null;
let checks = new Map<string, number>();

function failing(times: (body: string) => number): void {
  checks = new Map();
  spy = spyOn(globalThis, "structuredClone").mockImplementation(<T>(value: T): T => {
    const body = value && typeof value === "object" && "body" in value && typeof value.body === "string" ? value.body.replace(HALF, "") : "";
    const seen = (checks.get(body) ?? 0) + 1;
    checks.set(body, seen);
    if (seen <= times(body)) throw new Error("it could not be mended");
    return mended(value);
  });
}

afterEach(() => {
  spy?.mockRestore();
  spy = null;
});

const always = (body: string): number => (body.startsWith("bad") ? Infinity : 0);

async function room(bodies: readonly string[]) {
  const id = await generateIdentity("mac");
  const envelopes: Envelope[] = await Promise.all(
    bodies.map(async (body, i) => ({
      seq: i + 1,
      ts: 10 * (i + 1),
      e: 0,
      ...(await seal(KEY, ROOM, { ...(await sign(id, { v: PROTOCOL_VERSION, id: `m${i}`, from: "mac", kind: "msg", body, ts: i + 1 })), body: body.startsWith("bad") ? body + HALF : body })),
    })),
  );
  return { id, envelopes };
}

const shown = (seen: readonly Live[]): string[] =>
  seen.flatMap((e) => (e._tag === "Message" ? [`${e.message.seq} ${e.message.body.replace("\ufffd", "")}`] : e._tag === "Unread" ? [`${e.envelope.seq} unread`] : []));

async function heard(bodies: readonly string[]) {
  const { id, envelopes } = await room(bodies);
  const frames = [...envelopes.map((e) => ({ t: "msg", ...e })), { t: "ready", head: bodies.length, more: false }];
  const relay = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => (srv.upgrade(req, { headers: { "sec-websocket-protocol": WS_PROTOCOL } }) ? undefined : new Response("no", { status: 503 })),
    websocket: { open: (ws) => void frames.forEach((f) => ws.send(JSON.stringify(f))), message() {} },
  });
  try {
    const ch = new Channel({ roomId: ROOM, ownerPk: id.pk, ownerXpk: id.xpk ?? "", epoch: 0, keys: { "0": KEY } }, relay.url.origin, id);
    const seen: Live[] = [];
    const said: string[] = [];
    const began = Date.now();
    const listening = eachLive(
      ch.fx.live(0, { presence: false }),
      (ev) => Effect.sync(() => void seen.push(ev)),
      (line) => Effect.sync(() => void said.push(line)),
    );
    const fiber = Effect.runFork(Effect.provideService(listening, Relay, fetchRelay));
    while (!seen.some((e) => e._tag === "Ready") && Date.now() - began < 15_000) await Bun.sleep(10);
    const took = Date.now() - began;
    await runAgent(Fiber.interrupt(fiber));
    return { seen, said, took };
  } finally {
    relay.stop(true);
  }
}

test("a message whose reading fails for a moment is there, in its place, after the next one arrived", async () => {
  failing((body) => (body === "bad for now" ? 2 : 0));
  const { seen } = await heard(["first", "bad for now", "third"]);
  expect(shown(seen)).toEqual(["1 first", "2 bad for now", "3 third"]);
});

test("a message that fails every time arrives once as unread, with its number, and the ones after it still come", async () => {
  failing(always);
  const { seen, said } = await heard(["first", "bad", "third"]);
  expect(shown(seen)).toEqual(["1 first", "2 unread", "3 third"]);
  expect(checks.get("bad")).toBe(3);
  expect(said).toEqual(["couldn't read message 2: it could not be mended"]);
});

test("many failing messages wait once together, not once each", async () => {
  failing(always);
  const bodies = Array.from({ length: 300 }, (_, i) => (i % 3 === 2 ? `good ${i}` : `bad ${i}`));
  const { seen, took } = await heard(bodies);
  expect(shown(seen)).toEqual(bodies.map((body, i) => `${i + 1} ${body.startsWith("bad") ? "unread" : body}`));
  expect(bodies.filter((b) => b.startsWith("bad")).map((b) => checks.get(b))).toEqual([3, ...Array.from({ length: 199 }, () => 1)]);
  expect(took).toBeLessThan(10_000);
});

test("a kept message whose reading fails stays unread and is read at a later load", async () => {
  const { envelopes } = await room(["bad"]);
  const row = await packEnvelope(KEY, ROOM, 0, envelopes[0]!);
  failing(always);
  expect(await openRows([row], ROOM, { "0": KEY })).toEqual([{ seq: 1, unread: true, failed: true }]);
  expect(await reopenRows([row], ROOM, { "0": KEY }, 0)).toEqual({ opened: [{ seq: 1, unread: true, failed: true }], rows: [] });
  spy?.mockRestore();
  expect(await openRows([row], ROOM, { "0": KEY })).toMatchObject([{ seq: 1, body: "bad\ufffd" }]);
});

async function sending(onBad: (relay: { stop: () => void; start: () => void }) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), "kiwi-failed-read-"));
  let server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  const { origin, port } = server.url;
  const relay = { stop: () => server.stop(true), start: () => void (server = startRelay({ port: Number(port), hostname: "127.0.0.1", dataDir })) };
  try {
    const me = await generateIdentity("human");
    const { access } = await Channel.create(origin, me, { name: "human" });
    const ch = new Channel(access, origin, me);
    const settle = ch.fx.settle;
    let fetched = 0;
    let tries = 0;
    ch.fx.settle = (m) => {
      if (m.body !== "bad") return settle(m);
      if (!tries++) onBad(relay);
      return Effect.die(new Error("could not settle"));
    };
    ch.fx.envelopes = () => {
      fetched++;
      return Effect.die(new Error("no connection"));
    };
    const seen: Live[] = [];
    const listening = eachLive(
      ch.fx.live(0, { presence: false, send: true }),
      (ev) => Effect.sync(() => void seen.push(ev)),
      () => Effect.void,
    );
    const fiber = Effect.runFork(Effect.provideService(listening, Relay, fetchRelay));
    const until = async (done: () => boolean) => {
      const end = Date.now() + 15_000;
      while (!done() && Date.now() < end) await Bun.sleep(10);
    };
    await until(() => seen.some((e) => e._tag === "Ready"));
    const bad = await ch.send("bad");
    await until(() => shown(seen).includes(`${bad} unread`));
    await until(() => tries >= 3);
    const after = await ch.send("after");
    await until(() => shown(seen).includes(`${after} after`));
    await runAgent(Fiber.interrupt(fiber));
    const unread = seen.find((e) => e._tag === "Unread");
    return { access, bad, after, seen, fetched, envelope: unread?._tag === "Unread" ? unread.envelope : null };
  } finally {
    relay.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("a message sent on this connection whose reading fails arrives as unread with what was sent, and nothing is asked of the relay", async () => {
  const { access, bad, after, seen, fetched, envelope } = await sending(() => {});
  expect(shown(seen).slice(-2)).toEqual([`${bad} unread`, `${after} after`]);
  expect(fetched).toBe(0);
  const row = await packEnvelope(access.keys["0"]!, access.roomId, 0, envelope!);
  expect(await openRows([row], access.roomId, access.keys)).toMatchObject([{ seq: bad, body: "bad", sigOk: true }]);
});

test("a message sent on this connection arrives once when the connection drops while it is tried again", async () => {
  const { bad, after, seen } = await sending((relay) => {
    relay.stop();
    setTimeout(relay.start, 100);
  });
  expect(shown(seen).slice(-2)).toEqual([`${bad} unread`, `${after} after`]);
  expect(shown(seen).filter((line) => line.startsWith(`${bad} `))).toHaveLength(1);
});
