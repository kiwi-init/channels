import { rosterOf, fold } from "@kiwi/core/state.ts";
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { Channel } from "@kiwi/core/client.ts";
import { seal } from "@kiwi/core/crypto.ts";
import { ChannelGone } from "@kiwi/core/client/errors.ts";
import type { ChannelFx } from "@kiwi/core/client/core.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { FoldBase } from "@kiwi/core/state.ts";
import { AgentLive, AgentSession, runAgent } from "../src/agent.ts";
import { appendCache, Cache, loadIdentity, readCache, saveIdentity, writeCursor } from "../src/config.ts";
import { identityDir } from "../src/config/identities.ts";
import { changeCache, clearOutgrown, forgetCache, loadCache, readBase, readUnopened, WAITS_BEHIND, savePiece, type Piece, type Unopened, type Writer } from "../src/config/cache.ts";
import { readCursor, readSeen } from "../src/config/cursors.ts";
import { deliveredUpTo, notePending, reachOf, settlePending } from "../src/hooks/delivered.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { OldRoom } from "./old-rooms.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

const noteUnopened = (roomId: string, waiting: Unopened, settled: readonly number[], by?: Writer) => savePiece(roomId, { rows: [], over: false, waiting, settled, skipped: [] }, by);

setDefaultTimeout(60_000);

const LETTER = "the spare key is under the blue pot";
const ROOM_NAME = "party planning";

type Seat = { id: Identity; ch: Channel };

let dataDir: string;
let home: string;
let was: string | undefined;
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;
let wren: Seat;
let finch: Seat;
let leaves: Seat;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-unopened-relay-"));
  home = mkdtempSync(join(tmpdir(), "kiwi-unopened-home-"));
  was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: OPEN_POLICY });
  s = await setupChannel(server.url.origin);
  const computer = await pairComputer(s.person);
  wren = await joinAgent(s, "wren", computer);
  finch = await joinAgent(s, "finch", computer);
  leaves = await joinAgent(s, "robin", computer);
  for (const seat of [wren, finch]) saveIdentity(seat.id, s.roomId);
});

afterEach(() => {
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function wipe() {
  for (const seat of [wren, finch]) rmSync(join(identityDir(s.roomId), `${seat.id.name}.json`));
  forgetCache(s.roomId);
}

const bodies = (messages: readonly Message[]) => messages.filter((m) => m.kind === "msg").map((m) => m.body);
const saved = () => bodies(readCache(s.roomId));
const pick = (id: Identity) => {
  if (!id.xpk) throw new Error(`${id.name} has no exchange key`);
  return { name: id.name, pk: id.pk, xpk: id.xpk };
};

function reader(seat: Seat) {
  const session = new AgentSession("ch", { ...seat.ch.access, relay: s.relay, code: s.code }, seat.id, () => {});
  const fx = session.ch.fx as { -readonly [K in keyof ChannelFx]: ChannelFx[K] };
  const { refreshKeys, envelopes } = fx;
  const asked: number[] = [];
  let online = true;
  fx.refreshKeys = () => Effect.suspend(() => (online ? refreshKeys() : Effect.fail(new ChannelGone("closed"))));
  fx.envelopes = (since, limit) => Effect.suspend(() => (asked.push(since + 1), envelopes(since, limit)));
  const reads: number[] = [];
  const { history } = fx;
  fx.history = (since) => Effect.suspend(() => (reads.push(since), history(since)));
  return { session, asked, reads, keys: (on: boolean) => void (online = on), read: async () => bodies((await runAgent(session.state())).messages) };
}

const newKey = async () => {
  await s.ownerCh.remove(leaves.id.pk);
  expect(s.ownerCh.access.epoch).toBe(1);
};

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(25);
  expect(done()).toBe(true);
}

function listenTo(session: AgentSession) {
  const heard: Message[] = [];
  const running = Effect.runFork(
    Effect.provide(
      session.listen((m) => Effect.sync(() => void heard.push(m)), { all: true, hold: false, marks: false }),
      AgentLive,
    ),
  );
  return { heard, stop: () => Effect.runPromise(Fiber.interrupt(running)) };
}

test("a listener that gets the channel's new key late hears what it missed, once and in order, and saves it", async () => {
  await s.ownerCh.send("one");
  writeCursor("ch", wren.id.name, 0);
  const late = reader(wren);
  const ears = listenTo(late.session);
  await waitFor(() => bodies(ears.heard).includes("one"));
  late.keys(false);
  await newKey();
  const two = await s.ownerCh.send("two");
  await waitFor(() => (readUnopened(s.roomId) ?? []).some(([seq]) => seq === two));
  expect(readCursor("ch", wren.id.name)).toBeLessThan(two);
  late.keys(true);
  const three = await s.ownerCh.send("three");
  await waitFor(() => bodies(ears.heard).includes("three") && readCursor("ch", wren.id.name) === three);
  await ears.stop();
  expect(bodies(ears.heard)).toEqual(["one", "two", "three"]);
  expect(saved()).toEqual(["one", "two", "three"]);
  expect(readUnopened(s.roomId)).toEqual([]);
  for (const seat of [wren, finch]) expect(await reader(seat).read()).toEqual(["one", "two", "three"]);
});

test("a listener on a quiet channel hears a message once its key is here, also when the first try fails", async () => {
  await s.ownerCh.send("one");
  writeCursor("ch", wren.id.name, 0);
  const late = reader(wren);
  Object.assign(late.session, { retryMs: 50 });
  const ears = listenTo(late.session);
  await waitFor(() => bodies(ears.heard).includes("one"));
  late.keys(false);
  const fx = late.session.ch.fx as { envelopes: ChannelFx["envelopes"]; history: ChannelFx["history"] };
  const { envelopes, history } = fx;
  let here = false;
  let failed = 0;
  const fails = () => !here || failed++ < 2;
  fx.history = (since) => Effect.suspend(() => (fails() ? Effect.fail(new ChannelGone("closed")) : history(since)));
  fx.envelopes = (since, limit) => Effect.suspend(() => (fails() ? Effect.fail(new ChannelGone("closed")) : envelopes(since, limit)));
  await newKey();
  const two = await s.ownerCh.send("two");
  await waitFor(() => (readUnopened(s.roomId) ?? []).some(([seq]) => seq === two));
  here = true;
  late.keys(true);
  await waitFor(() => bodies(ears.heard).includes("two") && readCursor("ch", wren.id.name) === two);
  await ears.stop();
  expect(failed).toBeGreaterThan(2);
  expect(bodies(ears.heard)).toEqual(["one", "two"]);
  expect(saved()).toEqual(["one", "two"]);
});

test("a message read past without its key is unread after a restart, once, for every agent on the computer", async () => {
  await s.ownerCh.send("one");
  for (const seat of [wren, finch]) writeCursor("ch", seat.id.name, 0);
  const late = reader(wren);
  late.keys(false);
  await newKey();
  const two = await s.ownerCh.send("two");
  expect(bodies((await runAgent(late.session.read({ all: true }))).messages)).toEqual(["one"]);
  expect(readCursor("ch", wren.id.name)).toBe(two - 1);
  expect(readUnopened(s.roomId)).toEqual([[two, 1]]);

  expect(bodies((await runAgent(reader(wren).session.read({ all: true }))).messages)).toEqual(["two"]);
  expect(bodies((await runAgent(reader(wren).session.read({ all: true }))).messages)).toEqual([]);
  expect(bodies((await runAgent(reader(finch).session.read({ all: true }))).messages)).toEqual(["one", "two"]);
  expect(saved()).toEqual(["one", "two"]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("an agent that never gets the key leaves the message to one that has it", async () => {
  await s.ownerCh.send("one");
  for (const seat of [wren, finch]) writeCursor("ch", seat.id.name, 0);
  const late = reader(wren);
  late.keys(false);
  await newKey();
  const two = await s.ownerCh.send("two");
  await runAgent(late.session.read({ all: true }));
  expect(readUnopened(s.roomId)).toEqual([[two, 1]]);

  const without = reader(finch);
  const { access } = without.session.ch;
  delete access.keys["1"];
  access.epoch = 2;
  (without.session.ch.fx as { refreshKeys: ChannelFx["refreshKeys"] }).refreshKeys = () => Effect.void;
  expect(bodies((await runAgent(without.session.read({ all: true }))).messages)).toEqual(["one"]);
  await without.read();
  expect(without.asked).toEqual([]);
  expect([...without.session.ch.unopened]).toEqual([]);
  expect(readUnopened(s.roomId)).toEqual([[two, 1]]);

  expect(bodies((await runAgent(reader(wren).session.read({ all: true }))).messages)).toEqual(["two"]);
  expect(saved()).toEqual(["one", "two"]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("a message without its key at the very end, or at the very start, is not asked for at every look", async () => {
  await s.ownerCh.send("one");
  const late = reader(wren);
  await late.read();
  late.keys(false);
  await newKey();
  const two = await s.ownerCh.send("two");
  expect(await late.read()).toEqual(["one"]);
  const { reads } = late;
  reads.length = 0;
  await late.read();
  await late.read();
  expect([...new Set(reads)]).toEqual([two]);

  const restarted = reader(finch);
  restarted.keys(false);
  changeCache(s.roomId, { kind: "replay", head: two, messages: [] });
  noteUnopened(s.roomId, [[1, 1]], []);
  await restarted.read();
  restarted.reads.length = 0;
  await restarted.read();
  expect([...new Set(restarted.reads)]).toEqual([two]);
});

test("a row another agent here recovered is read from the saved history by one still running", async () => {
  await s.ownerCh.send("one");
  const late = reader(wren);
  await late.read();
  late.keys(false);
  await newKey();
  await s.ownerCh.send("two");
  await s.ownerCh.send("three");
  expect(await late.read()).toEqual(["one"]);
  expect(await reader(finch).read()).toEqual(["one", "two", "three"]);
  expect(readUnopened(s.roomId)).toEqual([]);
  late.asked.length = 0;
  expect(await late.read()).toEqual(["one", "two", "three"]);
  expect(late.asked).toEqual([]);
});

test("nothing is saved past a message that could not be noted", async () => {
  await s.ownerCh.send("one");
  await reader(wren).read();
  const late = reader(wren);
  await late.read();
  late.keys(false);
  await newKey();
  const two = await s.ownerCh.send("two");
  const blocked = join(home, "cache", `${s.roomId}.jsonl.unopened`);
  mkdirSync(join(blocked, "full"), { recursive: true });
  expect(await late.read()).toEqual(["one"]);
  expect(saved()).toEqual(["one"]);
  rmSync(blocked, { recursive: true });
  expect(await late.read()).toEqual(["one"]);
  expect(readUnopened(s.roomId)).toEqual([[two, 1]]);
});

test("a hook that shows messages past one that waits never passes the one that waits, and shows none twice", () => {
  expect(reachOf([11, 13], [], 11)).toEqual({ upTo: 11, ahead: [13] });
  expect(reachOf([11, 13], [12], 14)).toEqual({ upTo: 11, ahead: [13] });
  expect(reachOf([11, 12], [13], 13)).toEqual({ upTo: 12, ahead: [] });
  expect(reachOf([], [12], 14)).toEqual({ upTo: 0, ahead: [] });
  writeCursor("ch", "wren", 0);
  notePending("ch", "wren", "s1", "t1", { upTo: 0, ahead: [2, 3] });
  expect(readSeen("ch", "wren").size).toBe(0);
  expect(settlePending("ch", "wren", "s1", "t1")).toBe(0);
  expect([...readSeen("ch", "wren")]).toEqual([2, 3]);
  expect(deliveredUpTo("ch", "wren", "s1")).toBe(0);
  const pending = (token: string) => join(home, "listen-hooks", `ch.wren.s1.${token}.pending`);
  notePending("ch", "wren", "s1", "t2", { upTo: 4, ahead: [6] }, ["a-doc"]);
  expect(readFileSync(pending("t2"), "utf8").split("\n")[0]).toBe("4");
  writeFileSync(pending("t3"), "5\na-doc");
  expect(settlePending("ch", "wren", "s1", "t3")).toBe(5);
  expect([...readSeen("ch", "wren")]).toEqual([2, 3]);
});

test("a private message that waited for its key is saved closed and shown to its member only", async () => {
  await s.ownerCh.send("one");
  const late = reader(wren);
  await late.read();
  late.keys(false);
  await newKey();
  const room = new OldRoom(s.ownerCh, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(wren.id)]);
  await room.letter(s.owner, LETTER);
  await s.ownerCh.send("two");
  expect(await late.read()).toEqual(["one"]);

  const other = reader(finch);
  expect(await other.read()).toEqual(["one", "two"]);
  expect(await reader(wren).read()).toEqual(["one", LETTER, "two"]);
  const disk = readdirSync(join(home, "cache"))
    .map((f) => join(home, "cache", f))
    .filter((f) => statSync(f).isFile())
    .map((f) => readFileSync(f, "utf8"))
    .join("");
  for (const words of [LETTER, ROOM_NAME]) expect(disk).not.toContain(words);

  other.asked.length = 0;
  await s.ownerCh.send("three");
  expect(await other.read()).toEqual(["one", "two", "three"]);
  const again = reader(finch);
  expect(await again.read()).toEqual(["one", "two", "three"]);
  expect([...other.asked, ...again.asked]).toEqual([]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test.each([
  ["torn", '[["'],
  ["empty", ""],
])("a damaged note (%s) is left alone, and has the saved history fetched again", async (_which, torn) => {
  for (const seat of [wren, finch]) writeCursor("ch", seat.id.name, 0);
  await s.ownerCh.send("one");
  const late = reader(wren);
  late.keys(false);
  await newKey();
  await s.ownerCh.send("two");
  await late.read();
  await s.ownerCh.send("three");
  await late.read();
  const live = reader(wren);
  live.keys(false);
  await live.read();
  const note = join(home, "cache", `${s.roomId}.jsonl.unopened`);
  expect(existsSync(note)).toBe(true);
  writeFileSync(note, torn);
  const before = saved();
  const four = await s.ownerCh.send("four");
  for (let i = 0; i < 2; i++) await live.read();
  expect(live.session.ch.unopened.has(four)).toBe(true);
  expect(readFileSync(note, "utf8")).toBe(torn);
  expect(saved()).toEqual(before);
  expect(bodies((await runAgent(reader(finch).session.read({ all: true }))).messages)).toEqual(["one", "two", "three", "four"]);
  expect(saved()).toEqual(["one", "two", "three", "four"]);
  expect(existsSync(note)).toBe(false);
});

test("a waiting message the relay no longer has is let go after one question", async () => {
  await s.ownerCh.send("one");
  const two = await s.ownerCh.send("two");
  await reader(wren).read();
  changeCache(s.roomId, { kind: "replay", head: two, messages: readCache(s.roomId).filter((m) => m.seq !== two - 1) });
  noteUnopened(s.roomId, [[two - 1, 0]], []);
  const first = reader(wren);
  (first.session.ch.fx as { envelopes: ChannelFx["envelopes"] }).envelopes = (since) => Effect.sync(() => (first.asked.push(since + 1), { head: two, messages: [] }));
  await first.read();
  await first.read();
  expect(first.asked).toEqual([two - 1]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("a message whose key never comes holds the saved history back for a fixed number of later ones, and its note goes with the trim", async () => {
  const last = await s.ownerCh.send("one");
  await reader(wren).read();
  const [row] = readCache(s.roomId).filter((m) => m.seq === last);
  if (!row) throw new Error("the message was not saved");
  const saw = async (head: number) => {
    const late = reader(wren);
    late.keys(false);
    changeCache(s.roomId, { kind: "replay", head, messages: [{ ...row, seq: head }] });
    noteUnopened(s.roomId, [[last, 9]], []);
    (late.session.ch.fx as { history: ChannelFx["history"] }).history = () => Effect.succeed({ head, messages: [], first: null, through: head, whole: false });
    await runAgent(late.session.sync(null));
    const noted = readUnopened(s.roomId);
    return { waits: [...late.session.ch.unopened.keys()], noted, trims: changeCache(s.roomId, { kind: "trim", base: { n: last } as FoldBase }) };
  };
  expect(await saw(last + WAITS_BEHIND)).toEqual({ waits: [last], noted: [[last, 9]], trims: false });
  expect(await saw(last + WAITS_BEHIND + 1)).toEqual({ waits: [last], noted: [[last, 9]], trims: true });
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("past the limit the history is trimmed for real, and the message can still be asked for", async () => {
  const one = await s.ownerCh.send("one");
  await reader(wren).read();
  const row = readCache(s.roomId).find((m) => m.seq === one);
  if (!row) throw new Error("the message was not saved");
  const read = async (head: number) => {
    const rows = Array.from({ length: 900 }, (_, i) => ({ ...row, id: `later-${i}`, body: `later ${i}`, seq: head - 899 + i }));
    changeCache(s.roomId, { kind: "replay", head, messages: [...readCache(s.roomId).filter((m) => m.seq < one), ...rows] });
    noteUnopened(s.roomId, [[one, 9]], []);
    const { session } = reader(wren);
    const { messages, state } = await runAgent(session.state());
    return { noted: readUnopened(s.roomId), rows: saved().length, one: (await runAgent(session.message(one, messages, state)))?.body };
  };
  expect(await read(one + WAITS_BEHIND)).toEqual({ noted: [[one, 9]], rows: 900, one: undefined });
  expect(await read(one + WAITS_BEHIND + 1)).toEqual({ noted: [], rows: 300, one: "one" });
});

test("an agent still running does not put a note back after another one trimmed past it, and lets go of the message", async () => {
  const one = await s.ownerCh.send("one");
  const two = await s.ownerCh.send("two");
  await s.ownerCh.send("three");
  await reader(wren).read();
  const rows = readCache(s.roomId).filter((m) => m.seq !== two);
  const row = rows.find((m) => m.seq === one);
  if (!row) throw new Error("the message was not saved");
  changeCache(s.roomId, { kind: "replay", head: two + 1, messages: rows });
  noteUnopened(s.roomId, [[two, 9]], []);
  const running = reader(wren);
  await running.read();
  expect([...running.session.ch.unopened.keys()]).toEqual([two]);

  const head = two + WAITS_BEHIND + 1;
  const later = Array.from({ length: 900 }, (_, i) => ({ ...row, id: `later-${i}`, body: `later ${i}`, seq: head - 899 + i }));
  changeCache(s.roomId, { kind: "replay", head, messages: [...rows, ...later] });
  await reader(finch).read();
  expect(readUnopened(s.roomId)).toEqual([]);

  await running.read();
  await running.read();
  expect(readUnopened(s.roomId)).toEqual([]);
  expect([...running.session.ch.unopened.keys()]).toEqual([]);
});

test("a message the saved base covers is not noted, and whoever notes it is told", async () => {
  const last = await s.ownerCh.send("one");
  await reader(wren).read();
  expect(changeCache(s.roomId, { kind: "keepBase", base: { n: last } as FoldBase })).toBe(true);
  expect(
    noteUnopened(
      s.roomId,
      [
        [last, 9],
        [last + 1, 9],
      ],
      [],
    ),
  ).toEqual({ kind: "noted", covered: [last] });
  expect(readUnopened(s.roomId)).toEqual([[last + 1, 9]]);
});

test("a noted message ahead of the saved history leaves no hole before it", async () => {
  await s.ownerCh.send("one");
  await reader(wren).read();
  await s.ownerCh.send("two");
  const three = await s.ownerCh.send("three");
  noteUnopened(s.roomId, [[three, 0]], []);
  expect(await reader(finch).read()).toEqual(["one", "two", "three"]);
  expect(saved()).toEqual(["one", "two", "three"]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("a session that had read further leaves no hole when a damaged note has the saved history thrown away", async () => {
  const one = await s.ownerCh.send("one");
  await s.ownerCh.send("two");
  const three = await s.ownerCh.send("three");
  await reader(wren).read();
  changeCache(s.roomId, { kind: "replay", head: three, messages: readCache(s.roomId).filter((m) => m.seq !== one) });
  noteUnopened(s.roomId, [[one, 9]], []);
  const ahead = reader(wren);
  expect(await ahead.read()).toEqual(["two", "three"]);
  writeFileSync(join(home, "cache", `${s.roomId}.jsonl.unopened`), "[[");
  expect(loadCache(s.roomId).log).toEqual([]);
  await s.ownerCh.send("four");
  expect(await ahead.read()).toContain("four");
  expect(saved()).toEqual([]);
  expect(readUnopened(s.roomId)).toEqual([]);
  expect(await reader(finch).read()).toEqual(["one", "two", "three", "four"]);
  expect(saved()).toEqual(["one", "two", "three", "four"]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("a damaged note throws nothing away before the new mark is written", async () => {
  await s.ownerCh.send("one");
  const ahead = reader(wren);
  await ahead.read();
  const at = join(home, "cache", `${s.roomId}.jsonl`);
  writeFileSync(`${at}.unopened`, "[[");
  mkdirSync(join(`${at}.mark`, "full"), { recursive: true });
  expect(() => loadCache(s.roomId)).toThrow();
  expect(saved()).toEqual(["one"]);
  expect(readFileSync(`${at}.unopened`, "utf8")).toBe("[[");
  rmSync(`${at}.mark`, { recursive: true });
  const { log, mark } = loadCache(s.roomId);
  expect(log).toEqual([]);
  expect(mark).not.toBe(ahead.session.writer.mark);
  expect(readUnopened(s.roomId)).toEqual([]);
});

for (const stop of ["before anything is removed", "halfway through the removal"])
  test(`a stop after the new mark, ${stop}, shuts old sessions out and the next load does it again`, async () => {
    await s.ownerCh.send("one");
    const ahead = reader(wren);
    await ahead.read();
    const at = join(home, "cache", `${s.roomId}.jsonl`);
    writeFileSync(`${at}.unopened`, "[[");
    if (stop === "before anything is removed") writeFileSync(`${at}.mark`, "new");
    else {
      rmSync(`${at}.seq`);
      mkdirSync(join(`${at}.seq`, "full"), { recursive: true });
      expect(() => loadCache(s.roomId)).toThrow();
      rmSync(`${at}.seq`, { recursive: true });
    }
    const left = saved();
    await s.ownerCh.send("two");
    expect(await ahead.read()).toEqual(["one", "two"]);
    expect(saved()).toEqual(left);
    expect(readFileSync(`${at}.unopened`, "utf8")).toBe("[[");
    expect(await reader(finch).read()).toEqual(["one", "two"]);
    expect(saved()).toEqual(["one", "two"]);
    expect(readUnopened(s.roomId)).toEqual([]);
  });

for (const again of ["another agent", "the same name", "another agent, after an older version left the mark,"])
  test(`a session writes nothing any more once its channel was wiped, also when ${again} joins it again`, async () => {
    const paused = (at: "load" | "history") => {
      const seat = reader(wren);
      const open = Promise.withResolvers<void>();
      const there = Promise.withResolvers<void>();
      const wait = Effect.suspend(() => (there.resolve(), Effect.promise(() => open.promise)));
      const fx = seat.session.ch.fx as { history: ChannelFx["history"] };
      const { history } = fx;
      if (at === "history") fx.history = (since) => Effect.tap(history(since), () => wait);
      const load = Effect.updateService(Cache, (cache) => ({ ...cache, load: (roomId: string) => Effect.andThen(at === "load" ? wait : Effect.void, cache.load(roomId)) }));
      return { there: there.promise, reading: runAgent(load(seat.session.state())), session: seat.session, open: open.resolve };
    };
    await s.ownerCh.send("one");
    await reader(wren).read();
    writeFileSync(join(home, "cache", `${s.roomId}.jsonl.unopened`), "[[");
    const old = reader(wren);
    await old.read();
    const late = [paused("history"), paused("load")];
    await Promise.all(late.map((l) => l.there));

    await s.ownerCh.send("two");
    old.keys(false);
    await newKey();
    await s.ownerCh.send("three");
    const older = again.includes("older");
    wipe();
    if (older) writeFileSync(join(home, "cache", `${s.roomId}.jsonl.mark`), old.session.writer.mark);
    await old.read();
    if (again === "the same name") await loadIdentity(wren.id.name, s.roomId);
    else saveIdentity(finch.id, s.roomId);
    await old.read();
    for (const l of late) l.open();
    await Promise.all(late.map((l) => l.reading));
    for (const l of late) await runAgent(l.session.state());
    Object.assign(old.session.ch.access.keys, s.ownerCh.access.keys);
    expect(await old.read()).toEqual(["one", "two", "three"]);

    const { messages } = await runAgent(old.session.state());
    const { writer } = old.session;
    appendCache(s.roomId, messages, writer);
    expect(changeCache(s.roomId, { kind: "keepBase", base: { n: 1 } as FoldBase }, writer)).toBe(false);
    expect(changeCache(s.roomId, { kind: "merge", messages }, writer)).toBe(false);
    noteUnopened(s.roomId, [[1, 9]], [], writer);
    expect(readdirSync(join(home, "cache")).filter((f) => f.startsWith(s.roomId))).toEqual(older ? [`${s.roomId}.jsonl.mark`] : []);

    if (again === "the same name") return;
    expect(await reader(finch).read()).toEqual(["one", "two", "three"]);
    expect(saved()).toEqual(["one", "two", "three"]);
  });

for (const step of [1, 2, 3, 4])
  test(`a stop before step ${step} of the saving loses nothing and leaves no hole`, async () => {
    const stopping = (left: number) => {
      const writes = <A>(write: Effect.Effect<A>): Effect.Effect<A> => Effect.suspend(() => (--left > 0 ? write : Effect.die(new Error("stopped"))));
      return Effect.updateService(Cache, (cache) => ({
        ...cache,
        append: (...a: Parameters<typeof cache.append>) => writes(cache.append(...a)),
        change: (...a: Parameters<typeof cache.change>) => writes(cache.change(...a)),
        save: (...a: Parameters<typeof cache.save>) => writes(cache.save(...a)),
      }));
    };
    const whole = async (bodiesNow: string[]) => {
      expect(await reader(finch).read()).toEqual(bodiesNow);
      expect(saved()).toEqual(bodiesNow);
      const seqs = readCache(s.roomId).map((m) => m.seq);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
      expect(readUnopened(s.roomId)).toEqual([]);
    };
    await s.ownerCh.send("one");
    const late = reader(wren);
    late.keys(false);
    await late.read();
    await newKey();
    await s.ownerCh.send("two");
    await runAgent(stopping(step)(late.session.state())).catch(() => null);
    await whole(["one", "two"]);

    await s.ownerCh.send("three");
    const four = await s.ownerCh.send("four");
    noteUnopened(s.roomId, [[four, 1]], []);
    await runAgent(stopping(step)(reader(wren).session.state())).catch(() => null);
    await whole(["one", "two", "three", "four"]);
  });

const notAMessage = (payload: { kind: string } | null = { kind: "msg" }) => {
  const json = { toJSON: () => payload };
  return seal(s.ownerCh.access.keys["0"]!, s.roomId, json);
};
const STOPS: Record<string, (piece: Piece) => Piece> = {
  "the new notes": (piece) => ({ ...piece, skipped: [], rows: [], settled: [] }),
  "the skipped numbers": (piece) => ({ ...piece, rows: [], settled: [] }),
  "the messages": (piece) => ({ ...piece, settled: [] }),
};
for (const [step, upTo] of Object.entries(STOPS))
  for (const place of ["inside its page", "at the end of its page", "from an earlier page"])
    test(`a writer that stops after ${step} loses nothing, with a waiting message ${place}`, async () => {
      await s.ownerCh.send("one");
      const late = reader(wren);
      await late.read();
      const kept: { base?: FoldBase } = {};
      const { messages } = await s.ownerCh.history(0);
      fold(messages, rosterOf(await s.ownerCh.members()), Date.now(), undefined, undefined, null, (b) => void (kept.base = b));
      const held = kept.base!.n;
      expect(held).toBe(messages.at(-1)!.seq);
      changeCache(s.roomId, { kind: "keepBase", base: kept.base! });
      const torn = await s.ownerCh.send("torn on the way");
      const seqs = [await s.ownerCh.send("two"), await s.ownerCh.send("three"), await s.ownerCh.send("four")];
      const waits = place === "at the end of its page" ? seqs[2]! : seqs[1]!;
      const fx = late.session.ch.fx as { -readonly [K in keyof ChannelFx]: ChannelFx[K] };
      const { decrypt } = fx;
      const malformed = await notAMessage();
      fx.decrypt = (env) => decrypt(env.seq === torn ? { ...env, ...malformed } : env.seq === waits ? { ...env, e: 9 } : env);
      const cut = (part: (piece: Piece) => Piece, stops: boolean) =>
        Effect.updateService(Cache, (cache) => ({
          ...cache,
          save: (room: string, piece: Piece, by: Writer) => {
            const waiting = piece.waiting.map(([seq]) => [seq, 0] as const);
            const done = cache.save(room, part({ ...piece, waiting }), by);
            return stops ? Effect.andThen(done, Effect.die(new Error("stopped"))) : done;
          },
        }));
      const earlier = place === "from an earlier page";
      await runAgent(cut(earlier ? (piece) => piece : upTo, !earlier)(late.session.state())).catch(() => null);
      expect(readUnopened(s.roomId)).toEqual([[waits, 0]]);
      if (earlier) await runAgent(cut(upTo, true)(reader(wren).session.state())).catch(() => null);
      await reader(finch).read();
      expect(saved()).toEqual(expect.arrayContaining(["two", "three", "four"]));
      expect(readUnopened(s.roomId)).toEqual([]);
      changeCache(s.roomId, { kind: "dropGapped", first: seqs[2]! + 1 });
      expect(readBase(s.roomId)?.n).toBe(held);
    });

test("an agent still running notes nothing for a channel that was left on this computer", () => {
  noteUnopened(s.roomId, [[1, 9]], []);
  expect(readUnopened(s.roomId)).toEqual([[1, 9]]);
  wipe();
  expect(noteUnopened(s.roomId, [[1, 9]], [])).toEqual({ kind: "skipped" });
  expect(readUnopened(s.roomId)).toEqual([]);
});

const keysAway = (away: boolean) => {
  const [here, there] = [join(home, "identities"), join(home, "away")];
  if (away) renameSync(here, there);
  else renameSync(there, here);
};

const older = (seq: number): Message => ({ v: 1, id: `older-${seq}`, from: "robin", kind: "msg", body: "", ts: 1, seq, sigOk: true, newer: { op: "msg.edit" } });

test("a late full read never shortens the saved history", async () => {
  await s.ownerCh.send("one");
  await reader(wren).read();
  const rows = readCache(s.roomId);
  const head = rows.at(-1)!.seq;
  await s.ownerCh.send("two");
  await s.ownerCh.send("three");
  const ahead = reader(finch);
  await ahead.read();
  expect(changeCache(s.roomId, { kind: "replay", head, messages: rows })).toBe(false);
  await s.ownerCh.send("four");
  await ahead.read();
  expect(await reader(wren).read()).toEqual(["one", "two", "three", "four"]);
  expect(saved()).toEqual(["one", "two", "three", "four"]);
});

test("a late full read takes no base and no noted number beyond its head away", async () => {
  const head = await s.ownerCh.send("one");
  await reader(wren).read();
  const messages = readCache(s.roomId);
  const replay = () => changeCache(s.roomId, { kind: "replay", head, messages });
  noteUnopened(s.roomId, [[head + 1, 1]], []);
  expect(replay()).toBe(false);
  expect(readUnopened(s.roomId)).toEqual([[head + 1, 1]]);
  noteUnopened(s.roomId, [], [head + 1]);
  noteUnopened(s.roomId, [[head, 1]], []);
  expect(changeCache(s.roomId, { kind: "replay", head, messages: messages.filter((m) => m.seq < head) })).toBe(true);
  expect(readUnopened(s.roomId)).toEqual([[head, 1]]);
  expect(replay()).toBe(true);
  expect(readUnopened(s.roomId)).toEqual([]);
  changeCache(s.roomId, { kind: "keepBase", base: { n: head + 1 } as FoldBase });
  expect(replay()).toBe(false);
  expect(readBase(s.roomId)?.n).toBe(head + 1);
});

for (const hasKey of [true, false])
  test(`what a reader with${hasKey ? "" : "out"} the new key could not write while its own key was away is written when it is back`, async () => {
    await s.ownerCh.send("one");
    const late = reader(wren);
    late.keys(false);
    await late.read();
    await newKey();
    if (hasKey) Object.assign(late.session.ch.access.keys, s.ownerCh.access.keys);
    const two = await s.ownerCh.send("two");
    keysAway(true);
    await late.read();
    expect(saved()).toEqual(["one"]);
    expect(readUnopened(s.roomId)).toEqual([]);
    keysAway(false);
    const three = await s.ownerCh.send("three");
    await late.read();
    expect(readUnopened(s.roomId)).toEqual(
      hasKey
        ? []
        : [
            [two, 1],
            [three, 1],
          ],
    );
    expect(await reader(finch).read()).toEqual(["one", "two", "three"]);
    expect(saved()).toEqual(["one", "two", "three"]);
  });

test("a message one reader could not write is put in its place when another one has saved past it", async () => {
  await s.ownerCh.send("one");
  const late = reader(wren);
  await late.read();
  await s.ownerCh.send("two");
  keysAway(true);
  await late.read();
  await s.ownerCh.send("three");
  const { messages } = await runAgent(reader(finch).session.state());
  keysAway(false);
  appendCache(s.roomId, messages.slice(-1));
  expect(saved()).toEqual(["one", "three"]);
  await late.read();
  expect(saved()).toEqual(["one", "two", "three"]);
  changeCache(s.roomId, { kind: "trim", base: { n: messages.at(-2)!.seq } as FoldBase });
  appendCache(s.roomId, messages);
  expect(saved()).toEqual(["three"]);
});

test("a message opened while the reader's own key was away is put in its place when it is back", async () => {
  await s.ownerCh.send("one");
  const late = reader(wren);
  late.keys(false);
  await late.read();
  await newKey();
  const two = await s.ownerCh.send("two");
  await late.read();
  expect(readUnopened(s.roomId)).toEqual([[two, 1]]);
  Object.assign(late.session.ch.access.keys, s.ownerCh.access.keys);
  keysAway(true);
  expect(await late.read()).toEqual(["one", "two"]);
  expect(saved()).toEqual(["one"]);
  keysAway(false);
  await late.read();
  expect(saved()).toEqual(["one", "two"]);
  expect(readUnopened(s.roomId)).toEqual([]);
});

for (const trimmed of [false, true])
  test(`a missing start read again while the reader's own key was away is ${trimmed ? "not brought back after a trim" : "filled by the same reader"}`, async () => {
    await s.ownerCh.send("one");
    await s.ownerCh.send("two");
    const head = await s.ownerCh.send("three");
    await reader(wren).read();
    changeCache(s.roomId, { kind: "replay", head, messages: readCache(s.roomId).filter((m) => m.seq === head) });
    const again = reader(finch);
    keysAway(true);
    expect(await again.read()).toEqual(["one", "two", "three"]);
    expect(saved()).toEqual(["three"]);
    keysAway(false);
    if (trimmed) expect(changeCache(s.roomId, { kind: "trim", base: { n: head - 1 } as FoldBase })).toBe(true);
    await again.read();
    expect(saved()).toEqual(trimmed ? ["three"] : ["one", "two", "three"]);
  });

test("nothing the saved base covers is written again", () => {
  changeCache(s.roomId, { kind: "keepBase", base: { n: 5 } as FoldBase });
  const rows = [4, 5, 6].map((seq) => ({ ...older(seq), newer: undefined }));
  const seqs = () => readCache(s.roomId).map((m) => m.seq);
  expect(appendCache(s.roomId, rows)).toBe(true);
  expect(seqs()).toEqual([6]);
  expect(changeCache(s.roomId, { kind: "merge", messages: rows })).toBe(true);
  expect(seqs()).toEqual([6]);
});

test("an append goes by the base file as it is now, also after it was replaced or removed", () => {
  const rows = (...all: number[]) => all.map((seq) => ({ ...older(seq), newer: undefined }));
  const seqs = () => readCache(s.roomId).map((m) => m.seq);
  const file = join(home, "cache", `${s.roomId}.jsonl.base`);
  changeCache(s.roomId, { kind: "keepBase", base: { n: 5 } as FoldBase });
  expect(appendCache(s.roomId, rows(5))).toBe(true);
  expect(seqs()).toEqual([]);
  writeFileSync(`${file}.next`, JSON.stringify({ n: 7 }));
  renameSync(`${file}.next`, file);
  expect(appendCache(s.roomId, rows(6, 7, 8))).toBe(true);
  expect(seqs()).toEqual([8]);
  rmSync(file);
  expect(appendCache(s.roomId, rows(7, 8, 9))).toBe(true);
  expect(seqs()).toEqual([7, 8, 9]);
});

test("an append waits while the base can't be read, and a damaged base doesn't stop it", () => {
  const rows = (...all: number[]) => all.map((seq) => ({ ...older(seq), newer: undefined }));
  const seqs = () => readCache(s.roomId).map((m) => m.seq);
  const file = join(home, "cache", `${s.roomId}.jsonl.base`);
  changeCache(s.roomId, { kind: "keepBase", base: { n: 5 } as FoldBase });
  renameSync(file, `${file}.away`);
  mkdirSync(file);
  expect(appendCache(s.roomId, rows(6))).toBe(false);
  expect(seqs()).toEqual([]);
  rmSync(file, { recursive: true });
  renameSync(`${file}.away`, file);
  expect(appendCache(s.roomId, rows(4, 5, 7))).toBe(true);
  expect(seqs()).toEqual([7]);
  for (const [at, damaged] of ['{"n":', "{}", '{"n":null}', '{"n":-1}', '{"n":"9"}', "null"].entries()) {
    writeFileSync(file, damaged);
    expect(appendCache(s.roomId, rows(8 + at))).toBe(true);
    expect(seqs().at(-1)).toBe(8 + at);
  }
});

test("a listener saves what it heard while its own key was away with the next message", async () => {
  await s.ownerCh.send("one");
  writeCursor("ch", wren.id.name, 0);
  const { session } = reader(wren);
  const { heard, stop } = listenTo(session);
  await waitFor(() => bodies(heard).includes("one"));
  keysAway(true);
  await s.ownerCh.send("two");
  await waitFor(() => bodies(heard).includes("two"));
  expect(saved()).toEqual(["one"]);
  keysAway(false);
  await s.ownerCh.send("three");
  await waitFor(() => bodies(heard).includes("three"));
  await waitFor(() => saved().includes("three"));
  expect(saved()).toEqual(["one", "two", "three"]);
  await stop();
});

test("a history from older rules is cleared once, and whoever had loaded it writes nothing more", async () => {
  appendCache(s.roomId, [older(2)]);
  const { mark } = loadCache(s.roomId);
  const old = { name: wren.id.name, pk: wren.id.pk, mark };
  const next = clearOutgrown(s.roomId, old);
  expect(next).toBe(loadCache(s.roomId).mark);
  expect(next).not.toBe(mark);
  await s.ownerCh.send("one");
  expect(await reader(finch).read()).toEqual(["one"]);
  expect(clearOutgrown(s.roomId)).toBeNull();
  expect(clearOutgrown(s.roomId, old)).toBeNull();
  expect(appendCache(s.roomId, [{ ...older(99), seq: 99 }], old)).toBe(false);
  expect(saved()).toEqual(["one"]);
});

test("a note left over from a trim that was cut short goes when the history is opened", async () => {
  const last = await s.ownerCh.send("one");
  await reader(wren).read();
  noteUnopened(
    s.roomId,
    [
      [last, 9],
      [last + 1, 9],
    ],
    [],
  );
  expect(changeCache(s.roomId, { kind: "keepBase", base: { n: last } as FoldBase })).toBe(true);
  expect(loadCache(s.roomId).unopened).toEqual([[last + 1, 9]]);
  expect(readUnopened(s.roomId)).toEqual([[last + 1, 9]]);
});

test("a trim that can't write its base leaves the note and the history", async () => {
  const last = await s.ownerCh.send("one");
  await reader(wren).read();
  const [row] = readCache(s.roomId).filter((m) => m.seq === last);
  if (!row) throw new Error("the message was not saved");
  const head = last + WAITS_BEHIND + 1;
  changeCache(s.roomId, { kind: "replay", head, messages: [{ ...row, seq: head }] });
  noteUnopened(s.roomId, [[last, 9]], []);
  const trim = (base: object) => changeCache(s.roomId, { kind: "trim", base: base as FoldBase });
  const full = () => {
    throw new Error("no space left on device");
  };
  expect(() => trim({ n: last, toJSON: full })).toThrow("no space left");
  expect(readUnopened(s.roomId)).toEqual([[last, 9]]);
  expect(saved()).toEqual(["one"]);
  expect(trim({ n: last })).toBe(true);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("the limit goes by the shared note, also for an agent that let go of the message itself", async () => {
  await s.ownerCh.send("one");
  const late = reader(wren);
  await late.read();
  late.keys(false);
  await newKey();
  const two = await s.ownerCh.send("two");
  await late.read();
  const without = reader(finch);
  const { access } = without.session.ch;
  delete access.keys["1"];
  access.epoch = 2;
  (without.session.ch.fx as { refreshKeys: ChannelFx["refreshKeys"] }).refreshKeys = () => Effect.void;
  await without.read();
  await without.read();
  expect([...without.session.ch.unopened]).toEqual([]);
  expect(readUnopened(s.roomId)).toEqual([[two, 1]]);
  const [row] = readCache(s.roomId);
  if (!row) throw new Error("nothing was saved");
  const trims = (head: number) => {
    changeCache(s.roomId, { kind: "replay", head, messages: [{ ...row, seq: head }] });
    return changeCache(s.roomId, { kind: "trim", base: { n: two } as FoldBase });
  };
  expect(trims(two + WAITS_BEHIND)).toBe(false);
  expect(trims(two + WAITS_BEHIND + 1)).toBe(true);
  expect(readUnopened(s.roomId)).toEqual([]);
});

test("the saved history is not trimmed past a message that still waits for its key", async () => {
  const last = await s.ownerCh.send("one");
  await reader(wren).read();
  const base = { n: last } as FoldBase;
  noteUnopened(s.roomId, [[last, 1]], []);
  expect(changeCache(s.roomId, { kind: "trim", base })).toBe(false);
  expect(saved()).toEqual(["one"]);
  noteUnopened(s.roomId, [], [last]);
  expect(existsSync(join(home, "cache", `${s.roomId}.jsonl.unopened`))).toBe(false);
  expect(changeCache(s.roomId, { kind: "trim", base })).toBe(true);
});

test("nothing newer is saved while the drop after a gap fails, and it is made up for later", async () => {
  await s.ownerCh.send("zero");
  await s.ownerCh.send("one");
  const ahead = reader(wren);
  await ahead.read();
  const held = readCache(s.roomId).at(-1)!.seq;
  changeCache(s.roomId, { kind: "keepBase", base: { n: held - 1 } as FoldBase });
  await s.ownerCh.send("gone from the relay");
  await s.ownerCh.send("two");
  const fx = ahead.session.ch.fx as { -readonly [K in keyof ChannelFx]: ChannelFx[K] };
  const { history } = fx;
  fx.history = (since) => Effect.map(history(since), (page) => ({ ...page, first: held + 2, messages: page.messages.filter((m) => m.seq !== held + 1) }));
  const failing = Effect.updateService(Cache, (cache) => ({
    ...cache,
    change: (...a: Parameters<typeof cache.change>) => (a[1].kind === "dropGapped" ? Effect.die(new Error("busy")) : cache.change(...a)),
  }));
  await runAgent(failing(ahead.session.state()));
  expect(readCache(s.roomId).at(-1)!.seq).toBe(held);
  expect(readBase(s.roomId)?.n).toBe(held - 1);
  await ahead.read();
  expect(readBase(s.roomId)).toBeNull();
  expect(readCache(s.roomId).at(-1)!.seq).toBe(held + 2);
});

test("nothing newer is saved while a new base can't be saved, also in the reads after it", async () => {
  await s.ownerCh.send("one");
  const made: { base?: FoldBase } = {};
  const { messages } = await s.ownerCh.history(0);
  fold(messages, rosterOf(await s.ownerCh.members()), Date.now(), undefined, undefined, null, (b) => void (made.base = b));
  const n = made.base!.n;
  await s.ownerCh.send("two");
  const late = reader(wren);
  const fx = late.session.ch.fx as { -readonly [K in keyof ChannelFx]: ChannelFx[K] };
  fx.relaySnapshot = () => Effect.succeed(made.base!);
  const failing = Effect.updateService(Cache, (cache) => ({
    ...cache,
    change: (...a: Parameters<typeof cache.change>) => (a[1].kind === "keepBase" ? Effect.succeed(false) : cache.change(...a)),
  }));
  await runAgent(failing(late.session.state()));
  await s.ownerCh.send("three");
  await runAgent(failing(late.session.state()));
  expect(readBase(s.roomId)).toBeNull();
  expect(saved()).toEqual([]);
  await late.read();
  expect(readBase(s.roomId)?.n).toBe(n);
  expect(readCache(s.roomId).map((m) => m.seq)).toEqual([n + 1, n + 2]);
});

for (const payload of [{ kind: "msg" }, null])
  test(`only a malformed message is remembered as skipped, not one that didn't open here (${JSON.stringify(payload)})`, async () => {
    await s.ownerCh.send("one");
    const first = reader(wren);
    await first.read();
    const held = readCache(s.roomId).at(-1)!.seq;
    changeCache(s.roomId, { kind: "keepBase", base: { n: held } as FoldBase });
    const fx = first.session.ch.fx as { -readonly [K in keyof ChannelFx]: ChannelFx[K] };
    const { decrypt } = fx;
    const malformed = await notAMessage(payload);
    fx.decrypt = (env) => decrypt(env.seq === held + 1 ? { ...env, ...malformed } : env.seq === held + 3 ? { ...env, ct: "AAAA" } : env);
    await s.ownerCh.send("torn on the way");
    await s.ownerCh.send("two");
    expect(await first.read()).toContain("two");
    const kept = readCache(s.roomId).flatMap((m) => (m.seq > held ? [m.seq] : []));
    expect(kept).toEqual([held + 2]);
    expect(changeCache(s.roomId, { kind: "dropGapped", first: held + 3 })).toBe(true);
    expect(readBase(s.roomId)?.n).toBe(held);
    await s.ownerCh.send("closed to this agent");
    await s.ownerCh.send("four");
    expect(await first.read()).toContain("four");
    expect(changeCache(s.roomId, { kind: "dropGapped", first: held + 5 })).toBe(true);
    expect(readBase(s.roomId)).toBeNull();
  });
