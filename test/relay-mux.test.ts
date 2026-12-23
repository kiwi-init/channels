import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { WS_PROTOCOL } from "@kiwi/core/protocol.ts";
import { dialRoomAt, startRelay } from "../src/relay/bun.ts";
import { muxSession, MUX_PATH, refusedCode, type DialRoom, type MuxSession, type RoomLink } from "../src/relay/mux.ts";
import { setupChannel } from "./owner.ts";

setDefaultTimeout(30_000);

const dataDir = mkdtempSync(join(tmpdir(), "kiwi-relay-mux-"));
let server: ReturnType<typeof startRelay>;
let relay: string;
beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});
afterAll(() => {
  server.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

type Frame = Record<string, unknown>;

function mux(): Promise<{ ws: WebSocket; next: (pred: (f: Frame) => boolean) => Promise<Frame> }> {
  const ws = new WebSocket(`${relay.replace(/^http/, "ws")}${MUX_PATH}`, [WS_PROTOCOL]);
  const seen: Frame[] = [];
  const waiting: { pred: (f: Frame) => boolean; resolve: (f: Frame) => void }[] = [];
  ws.onmessage = (e) => {
    const f = JSON.parse(String(e.data)) as Frame;
    const w = waiting.findIndex((x) => x.pred(f));
    if (w >= 0) waiting.splice(w, 1)[0]!.resolve(f);
    else seen.push(f);
  };
  const next = (pred: (f: Frame) => boolean) =>
    new Promise<Frame>((resolve) => {
      const i = seen.findIndex(pred);
      if (i >= 0) return resolve(seen.splice(i, 1)[0]!);
      waiting.push({ pred, resolve });
    });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ ws, next });
    ws.onerror = () => reject(new Error("mux didn't open"));
  });
}

const inner = (f: Frame): Frame => JSON.parse(String(f.f)) as Frame;

test("one socket carries two rooms, each checked like its own socket", async () => {
  const [a, b] = await Promise.all([setupChannel(relay), setupChannel(relay)]);
  const { ws, next } = await mux();
  for (const [ch, s] of [
    [1, a],
    [2, b],
  ] as const) {
    const query = "since=0";
    ws.send(JSON.stringify({ t: "open", ch, room: s.roomId, query, auth: await signRequest(s.owner, s.roomId, "GET", `/ws?${query}`) }));
  }
  await next((f) => f.t === "opened" && f.ch === 1);
  await next((f) => f.t === "opened" && f.ch === 2);
  const readyA = await next((f) => f.ch === 1 && inner(f).t === "ready");
  const readyB = await next((f) => f.ch === 2 && inner(f).t === "ready");
  expect([inner(readyA).t, inner(readyB).t]).toEqual(["ready", "ready"]);

  // A frame sent on a room reaches that room and its answer comes back on the same number.
  ws.send(JSON.stringify({ t: "send", ch: 2, f: JSON.stringify({ t: "nonsense" }) }));
  expect(inner(await next((f) => f.ch === 2 && inner(f).t === "err")).t).toBe("err");

  // A bad token is refused the way a room socket refuses it, with the status as the code.
  ws.send(JSON.stringify({ t: "open", ch: 3, room: a.roomId, query: "since=0", auth: "bad" }));
  const refused = await next((f) => f.t === "closed" && f.ch === 3);
  expect(refused.code).toBe(4401);

  ws.send(JSON.stringify({ t: "close", ch: 1 }));
  expect((await next((f) => f.t === "closed" && f.ch === 1)).code).toBe(1000);
  ws.send('{"t":"ping"}');
  await next((f) => f.t === "pong");
  ws.close();
});

test("the session refuses bad frames and caps nothing it can't name", async () => {
  const sent: string[] = [];
  const links: RoomLink[] = [];
  const s = muxSession(
    (f) => void sent.push(f),
    async () => {
      const l = { send: () => {}, close: () => {} };
      links.push(l);
      return l;
    },
  );
  s.message("nope");
  s.message(JSON.stringify({ t: "open", ch: 0 }));
  s.message(JSON.stringify({ t: "open", ch: 1, room: "zz", auth: "x" }));
  s.message(JSON.stringify({ t: "open", ch: 1, room: "a".repeat(32), query: "since=0", auth: "x" }));
  await Bun.sleep(0);
  expect(sent.map((f) => JSON.parse(f) as Frame)).toEqual([
    { t: "err", error: "not JSON" },
    { t: "err", error: "each frame needs a channel number ch" },
    { t: "closed", ch: 1, code: 4400, reason: "open needs room, query and auth" },
    { t: "opened", ch: 1 },
  ]);
  expect(s.rooms()).toBe(1);
  expect([refusedCode(403), refusedCode(410), refusedCode(200)]).toEqual([4403, 4410, 4500]);
});

test("a room closed while it was still opening leaves no second link behind", async () => {
  const sent: Frame[] = [];
  const closed: number[] = [];
  const opening: ((l: RoomLink) => void)[] = [];
  const s = muxSession(
    (f) => void sent.push(JSON.parse(f) as Frame),
    () => new Promise((resolve) => void opening.push(resolve)),
  );
  const open = (ch: number) => s.message(JSON.stringify({ t: "open", ch, room: "a".repeat(32), query: "since=0", auth: "x" }));
  open(1);
  s.message(JSON.stringify({ t: "close", ch: 1 }));
  open(2);
  opening.forEach((resolve, i) => resolve({ send: () => {}, close: () => void closed.push(i + 1) }));
  await Bun.sleep(0);
  expect(sent).toEqual([
    { t: "closed", ch: 1, code: 1000, reason: "closed by the client" },
    { t: "opened", ch: 2 },
  ]);
  expect(closed).toEqual([1]);
  expect(s.rooms()).toBe(1);
});

async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
  return done();
}

function silentRelay(refusesUpgrades: boolean) {
  const asked: string[] = [];
  let open = 0;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: () => void open++,
      close: () => void open--,
      data(socket, bytes) {
        const upgrade = /^upgrade: websocket/im.test(bytes.toString());
        asked.push(upgrade ? "upgrade" : "why");
        if (upgrade && refusesUpgrades) socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      },
    },
  });
  const sent: Frame[] = [];
  const session = (within: number) =>
    muxSession(
      (f) => void sent.push(JSON.parse(f) as Frame),
      dialRoomAt(() => `127.0.0.1:${server.port}`),
      within,
    );
  return { asked, sent, session, connections: () => open, [Symbol.dispose]: () => server.stop(true) };
}

const openRoom = (ch: number) => JSON.stringify({ t: "open", ch, room: "a".repeat(32), query: "since=0", auth: "x" });

for (const [what, refuses, asks] of [
  ["a room that never answers", false, ["upgrade"]],
  ["a refusal that never says why", true, ["upgrade", "why"]],
] as const) {
  test(`${what} is closed in time and its socket let go`, async () => {
    using relay = silentRelay(refuses);
    const s = relay.session(300);
    s.message(openRoom(1));
    expect(await until(() => relay.sent.length > 0)).toBe(true);
    expect(relay.sent).toEqual([{ t: "closed", ch: 1, code: 4504, reason: "the room didn't open in 0.3 s" }]);
    expect(relay.asked).toEqual([...asks]);
    expect(await until(() => relay.connections() === 0)).toBe(true);
    expect(s.rooms()).toBe(0);
    await Bun.sleep(100);
    expect(relay.sent.length).toBe(1);
  });
}

for (const [who, leave] of [
  ["the client closes it", (s: MuxSession) => s.message(JSON.stringify({ t: "close", ch: 1 }))],
  ["the client goes away", (s: MuxSession) => s.close()],
] as const) {
  test(`a room still opening lets its socket go when ${who}`, async () => {
    using relay = silentRelay(false);
    const s = relay.session(60_000);
    s.message(openRoom(1));
    expect(await until(() => relay.asked.length === 1)).toBe(true);
    leave(s);
    expect(await until(() => relay.connections() === 0)).toBe(true);
    expect(s.rooms()).toBe(0);
  });
}

test("a late refusal of a room the client closed doesn't close the room that took its number", async () => {
  const sent: Frame[] = [];
  const refuse: (() => void)[] = [];
  const s = muxSession(
    (f) => void sent.push(JSON.parse(f) as Frame),
    (_room, _query, _auth, on) => new Promise(() => void refuse.push(() => on.closed(4403, "removed"))),
  );
  s.message(openRoom(1));
  s.message(JSON.stringify({ t: "close", ch: 1 }));
  s.message(openRoom(1));
  refuse[0]!();
  expect(s.rooms()).toBe(1);
  expect(sent).toEqual([{ t: "closed", ch: 1, code: 1000, reason: "closed by the client" }]);
  s.close();
});

test("a room that opened stays open past the time it had to open in", async () => {
  const sent: Frame[] = [];
  const s = muxSession(
    (f) => void sent.push(JSON.parse(f) as Frame),
    async () => ({ send: () => {}, close: () => {} }),
    50,
  );
  s.message(openRoom(1));
  await Bun.sleep(150);
  expect(sent).toEqual([{ t: "opened", ch: 1 }]);
  expect(s.rooms()).toBe(1);
});

for (const replacement of ["still opening", "open"] as const) {
  test(`what an ended room still says never reaches the room that took its number, ${replacement}`, async () => {
    const sent: Frame[] = [];
    const rooms: { on: Parameters<DialRoom>[3]; signal: AbortSignal; open: () => void; heard: string[]; closed: number }[] = [];
    const s = muxSession(
      (f) => void sent.push(JSON.parse(f) as Frame),
      (_room, _query, _auth, on, signal) =>
        new Promise((resolve) => {
          const room = { on, signal, heard: [] as string[], closed: 0, open: () => resolve({ send: (f) => void room.heard.push(f), close: () => void room.closed++ }) };
          rooms.push(room);
        }),
      200,
    );
    s.message(openRoom(1));
    rooms[0]!.open();
    await Bun.sleep(0);
    s.message(JSON.stringify({ t: "close", ch: 1 }));
    s.message(openRoom(1));
    if (replacement === "open") {
      rooms[1]!.open();
      await Bun.sleep(0);
    }
    rooms[0]!.on.frame("old");
    rooms[0]!.on.closed(1000, "closed by the client");
    const taken = replacement === "open" ? [{ t: "opened", ch: 1 }] : [];
    expect(sent).toEqual([{ t: "opened", ch: 1 }, { t: "closed", ch: 1, code: 1000, reason: "closed by the client" }, ...taken]);
    expect(s.rooms()).toBe(1);

    rooms[1]!.open();
    await Bun.sleep(0);
    rooms[1]!.on.frame("new");
    s.message(JSON.stringify({ t: "send", ch: 1, f: "hello" }));
    expect(sent.slice(-2)).toEqual([
      { t: "opened", ch: 1 },
      { ch: 1, f: "new" },
    ]);
    expect([rooms[0]!.heard, rooms[1]!.heard]).toEqual([[], ["hello"]]);
    const said = sent.length;
    s.close();
    await Bun.sleep(300);
    expect([rooms[0]!.closed, rooms[1]!.closed]).toEqual([1, 1]);
    expect(sent.length).toBe(said);
    expect(s.rooms()).toBe(0);
  });
}

test("a room still opening when its number was taken over ends with the link", async () => {
  const signals: AbortSignal[] = [];
  const rooms: ((l: RoomLink) => void)[] = [];
  const old: Parameters<DialRoom>[3][] = [];
  const s = muxSession(
    () => {},
    (_room, _query, _auth, on, signal) => {
      signals.push(signal);
      old.push(on);
      return new Promise((resolve) => void rooms.push(resolve));
    },
  );
  s.message(openRoom(1));
  rooms[0]!({ send: () => {}, close: () => {} });
  await Bun.sleep(0);
  s.message(JSON.stringify({ t: "close", ch: 1 }));
  s.message(openRoom(1));
  old[0]!.closed(1000, "closed by the client");
  s.close();
  expect(signals.map((x) => x.aborted)).toEqual([false, true]);
});
