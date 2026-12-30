import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { Channel } from "@kiwi/core/client.ts";
import type { Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { AgentLive, AgentSession, runAgent } from "../src/agent.ts";
import { fold, type FoldBase } from "@kiwi/core/state.ts";
import { appendCache, PRIVATE_LEFT, readCache, saveIdentity, updateConfig, wipeChannel, writeCursor } from "../src/config.ts";
import { changeCache, clearOutgrown, loadCache, type CacheChange } from "../src/config/cache.ts";
import { publicView } from "@kiwi/core/room-rules.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { OldRoom } from "./old-rooms.ts";
import { spawnOwned } from "./owned.ts";
import { joinAgent, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(120_000);

const LETTER = "the spare key is under the blue pot";
const ROOM_NAME = "party planning";

type Seat = { id: Identity; ch: Channel };

let dataDir: string;
let home: string;
let was: string | undefined;
let server: ReturnType<typeof startRelay>;
let s: OwnerSetup;
let inside: Seat;
let outside: Seat;

const pick = (id: Identity) => {
  if (!id.xpk) throw new Error(`${id.name} has no exchange key`);
  return { name: id.name, pk: id.pk, xpk: id.xpk };
};

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-private-cache-"));
  home = mkdtempSync(join(tmpdir(), "kiwi-private-home-"));
  was = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: OPEN_POLICY });
  s = await setupChannel(server.url.origin);
  const computer = await pairComputer(s.person);
  inside = await joinAgent(s, "wren", computer);
  outside = await joinAgent(s, "finch", computer);
  for (const seat of [inside, outside]) saveIdentity(seat.id, s.roomId);
});

async function makeRoom(): Promise<OldRoom> {
  const room = new OldRoom(s.ownerCh, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  const asked = await room.letter(s.owner, LETTER);
  await s.ownerCh.send("", { re: [asked], ev: { op: "task.add", title: "Water the plants" } });
  return room;
}

async function chatter(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    if (i % 20 === 0) setSystemTime(Date.now() + 61_000);
    await s.ownerCh.send(`hello all ${i}`);
  }
}

afterEach(() => {
  setSystemTime();
  server.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const text = (x: unknown): string => JSON.stringify(x, (_, v: unknown) => (v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));

async function privateTextSeenBy(seat: Seat): Promise<string[]> {
  const session = new AgentSession("ch", { ...seat.ch.access, relay: s.relay, code: s.code }, seat.id, () => {});
  const { messages, state } = await runAgent(session.state());
  const places = { log: messages, askHeads: state.askHeads, rooms: state.rooms, secret: state.secret };
  return Object.entries(places).flatMap(([place, held]) => [LETTER, ROOM_NAME].filter((t) => text(held).includes(t)).map((t) => `${place}: ${t}`));
}

const trimmed = () => existsSync(join(home, "cache", `${s.roomId}.jsonl.base`));

test("an agent outside a private room sees none of it when it reads alone", async () => {
  await makeRoom();
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("an agent outside a private room sees none of it after a member read on the same computer", async () => {
  await makeRoom();
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(trimmed()).toBe(false);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("an agent outside a private room sees none of it after a member's cache was trimmed", async () => {
  await chatter(850);
  await makeRoom();
  await privateTextSeenBy(inside);
  expect(trimmed()).toBe(true);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("a member still reads the private room after an agent outside it read first", async () => {
  await makeRoom();
  await privateTextSeenBy(outside);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});

test("a room made early keeps its messages through long chatter, for its member only", async () => {
  await makeRoom();
  await chatter(850);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(trimmed()).toBe(false);
  expect(await privateTextSeenBy(outside)).toEqual([]);
});

test("a fresh home replays a sealed channel instead of starting at its snapshot", async () => {
  await makeRoom();
  await chatter(5);
  expect(await runAgent(s.ownerCh.fx.snapshotIfDue(1))).toBeGreaterThan(0);
  expect((await runAgent(s.ownerCh.fx.relaySnapshot()))?.publicOnly).toBe(true);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});

const cacheFile = (end = "") => join(home, "cache", `${s.roomId}.jsonl${end}`);

async function oldCache(): Promise<Message[]> {
  const { messages } = await inside.ch.history(0);
  appendCache(s.roomId, messages);
  expect(readFileSync(cacheFile(), "utf8")).toContain(LETTER);
  return messages;
}

test("an old cache is replaced once the relay replayed everything", async () => {
  await makeRoom();
  await oldCache();
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(existsSync(cacheFile(".aside"))).toBe(false);
  expect(readFileSync(cacheFile(), "utf8")).not.toContain(LETTER);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
});

test("an old cache stays set aside while the relay is away", async () => {
  await makeRoom();
  await oldCache();
  server.stop(true);
  expect(
    await privateTextSeenBy(outside).then(
      () => "read",
      () => "refused",
    ),
  ).toBe("refused");
  expect(existsSync(cacheFile())).toBe(false);
  expect(readFileSync(cacheFile(".aside"), "utf8")).toContain(LETTER);
});

const LATE = "the cat gets fed at seven";
const seqs = (messages: readonly Message[]) => messages.map((m) => m.seq);
const readBy = (seat: Seat) => new AgentSession("ch", { ...seat.ch.access, relay: s.relay, code: s.code }, seat.id, () => {});

function serveFrom(dir: string): void {
  const port = Number(server.url.port);
  server.stop(true);
  server = startRelay({ port, hostname: "127.0.0.1", dataDir: dir, policy: OPEN_POLICY });
}

for (const trimmedTo of [0, 6])
  test(`an old cache outlives a relay that came back without its last messages${trimmedTo ? ", with a saved base past its end" : ""}`, async () => {
    const room = await makeRoom();
    server.stop(true);
    const older = mkdtempSync(join(tmpdir(), "kiwi-private-older-"));
    cpSync(dataDir, older, { recursive: true });
    serveFrom(dataDir);
    const late = await room.letter(s.owner, LATE);
    await chatter(4);
    const { messages } = await inside.ch.history(0);
    const kept: { base?: FoldBase } = {};
    if (trimmedTo) {
      const roster = await runAgent(readBy(inside).members());
      rmSync(join(home, "cache"), { recursive: true, force: true });
      fold(
        messages.filter((m) => m.seq <= trimmedTo),
        roster,
        Date.now(),
        null,
        null,
        null,
        (b) => void (kept.base = b),
      );
      expect(kept.base?.n).toBeGreaterThanOrEqual(late);
    }
    appendCache(
      s.roomId,
      messages.filter((m) => m.seq > trimmedTo),
    );
    if (kept.base) writeFileSync(cacheFile(".base"), JSON.stringify(kept.base));
    serveFrom(older);
    const session = readBy(inside);
    expect(text((await runAgent(session.state())).messages)).not.toContain(LATE);
    expect(session.missingPrivate()).toContain("still on this computer");
    expect(existsSync(cacheFile(trimmedTo ? ".base.aside" : ".aside"))).toBe(true);
    serveFrom(dataDir);
    expect(text((await runAgent(readBy(inside).state())).messages)).toContain(LATE);
    expect(readdirSync(join(home, "cache")).filter((f) => f.includes(".aside"))).toEqual([]);
    rmSync(older, { recursive: true, force: true });
  });

test("a private message sent after someone else's doesn't skip theirs, now or after a restart", async () => {
  const session = readBy(inside);
  const room = new OldRoom(session.ch, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  let top = (await runAgent(session.state())).messages.length;
  for (const others of [0, 0, 1, 2]) {
    await chatter(others);
    await room.letter(inside.id, LETTER);
    top += others + 1;
    const all = Array.from({ length: top }, (_, i) => i + 1);
    expect(seqs((await runAgent(session.state())).messages)).toEqual(all);
    expect(seqs((await runAgent(readBy(inside).state())).messages)).toEqual(all);
  }
});

test("leaving the channel keeps old private messages set aside, and rejoining brings them back", async () => {
  await makeRoom();
  await oldCache();
  updateConfig((cfg) => {
    cfg.channels.gone = { ...inside.ch.access, relay: s.relay, code: s.code };
  });
  expect(wipeChannel("gone", s.roomId)).toBe(true);
  expect(PRIVATE_LEFT).toContain("still on this computer");
  expect(existsSync(cacheFile())).toBe(false);
  expect(readFileSync(cacheFile(".aside"), "utf8")).toContain(LETTER);
  for (const seat of [inside, outside]) saveIdentity(seat.id, s.roomId);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  expect(existsSync(cacheFile(".aside"))).toBe(false);
  updateConfig((cfg) => {
    cfg.channels.gone = { ...inside.ch.access, relay: s.relay, code: s.code };
  });
  expect(wipeChannel("gone", s.roomId)).toBe(false);
  expect(existsSync(cacheFile())).toBe(false);
});

function olderVersionWrote(messages: readonly Message[], base?: FoldBase): void {
  mkdirSync(join(home, "cache"), { recursive: true });
  const kept = messages.filter((m) => m.seq > (base?.n ?? 0));
  appendFileSync(cacheFile(), kept.map((m) => `${JSON.stringify(m)}\n`).join(""));
  writeFileSync(cacheFile(".seq"), String(messages.at(-1)?.seq ?? 0));
  if (base) writeFileSync(cacheFile(".base"), JSON.stringify(base));
}

const asides = () => readdirSync(join(home, "cache")).filter((f) => f.includes(".aside"));

async function sealedLater(): Promise<{ short: string; messages: Message[] }> {
  await s.ownerCh.send("hello all");
  server.stop(true);
  const short = mkdtempSync(join(tmpdir(), "kiwi-private-short-"));
  cpSync(dataDir, short, { recursive: true });
  serveFrom(dataDir);
  await makeRoom();
  return { short, messages: (await inside.ch.history(0)).messages };
}

test("what an older version wrote after an update is set aside each time, shown to nobody and brought back later", async () => {
  const { short, messages } = await sealedLater();
  serveFrom(short);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  const running = readBy(inside);
  await runAgent(running.state());
  for (const times of [1, 2]) {
    olderVersionWrote(messages.filter((m) => m.seq > 1));
    await runAgent(running.state());
    expect(await privateTextSeenBy(outside)).toEqual([]);
    expect(await privateTextSeenBy(outside)).toEqual([]);
    expect(asides()).toHaveLength(times);
  }
  serveFrom(dataDir);
  expect(await privateTextSeenBy(outside)).toEqual([]);
  expect(asides()).toEqual([]);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  rmSync(short, { recursive: true, force: true });
});

test("whoever had loaded a history that was set aside since writes nothing more", async () => {
  const { short, messages } = await sealedLater();
  const rows = publicView(messages);
  appendCache(s.roomId, rows);
  const { mark } = loadCache(s.roomId);
  olderVersionWrote(messages.filter((m) => m.sealed));
  const now = loadCache(s.roomId);
  expect(now.aside).toBe(true);
  expect(now.mark).not.toBe(mark);
  const old = { name: outside.id.name, pk: outside.id.pk };
  expect(appendCache(s.roomId, rows.slice(-1), { ...old, mark })).toBe(false);
  expect(readCache(s.roomId)).toEqual([]);
  expect(appendCache(s.roomId, rows, { ...old, mark: now.mark })).toBe(true);
  rmSync(short, { recursive: true, force: true });
});

test("a private message an older version left out is read again after the update", async () => {
  const { short, messages } = await sealedLater();
  serveFrom(short);
  await privateTextSeenBy(outside);
  olderVersionWrote(messages.filter((m) => m.seq > 1 && !m.sealed));
  serveFrom(dataDir);
  expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  rmSync(short, { recursive: true, force: true });
});

for (const why of ["older rules", "outgrown", "poisoned", "holed", "plain"])
  test(`a short relay takes no private room from its member: ${why}`, async () => {
    await chatter(4);
    const { short, messages } = await sealedLater();
    const roster = await runAgent(readBy(inside).members());
    const kept: { base?: FoldBase } = {};
    fold(
      messages.filter((m) => m.seq <= 3),
      roster,
      Date.now(),
      null,
      null,
      null,
      (b) => void (kept.base = b),
    );
    await privateTextSeenBy(inside);
    expect(changeCache(s.roomId, { kind: "trim", base: kept.base! })).toBe(true);
    const bad: Partial<Record<string, Partial<FoldBase>>> = {
      "older rules": { rules: 1 },
      outgrown: { skipped: true, folded: 1 },
      poisoned: { rejected: [[1, "wren isn't a member"]] },
    };
    if (why === "holed") changeCache(s.roomId, { kind: "dropWrong", wrong: () => true });
    else writeFileSync(cacheFile(".base"), JSON.stringify({ ...kept.base, ...bad[why] }));
    writeFileSync(cacheFile(".form"), [cacheFile(), cacheFile(".base")].map((f) => (existsSync(f) ? statSync(f).size : "-")).join(":"));
    serveFrom(short);
    for (let look = 0; look < 2; look++) {
      expect(await privateTextSeenBy(outside)).toEqual([]);
      const { messages: seen, state } = await runAgent(readBy(inside).state());
      expect(text(seen)).toContain(LETTER);
      expect([...state.tasks.values()].map((t) => t.title)).toEqual(["Water the plants"]);
    }
    serveFrom(dataDir);
    expect(await privateTextSeenBy(outside)).toEqual([]);
    expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
    expect(asides()).toEqual([]);
    rmSync(short, { recursive: true, force: true });
  });

async function withoutTheFirst(n: number): Promise<string> {
  server.stop(true);
  const { Database } = await import("bun:sqlite");
  const pruned = mkdtempSync(join(tmpdir(), "kiwi-private-pruned-"));
  cpSync(dataDir, pruned, { recursive: true });
  for (const f of readdirSync(pruned, { recursive: true })
    .map(String)
    .filter((name) => /\.(db|sqlite)$/.test(name))) {
    const db = new Database(join(pruned, f));
    for (const { name } of db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      const cols = db.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${name}')`).all();
      if (cols.some((c) => c.name === "seq") && cols.some((c) => c.name === "ct")) db.run(`DELETE FROM "${name}" WHERE seq <= ${n}`);
    }
    db.close();
  }
  serveFrom(pruned);
  return pruned;
}

function listening(seat: Seat) {
  const heard: Message[] = [];
  writeCursor("ch", seat.id.name, 0);
  const session = readBy(seat);
  const running = Effect.runFork(
    Effect.provide(
      session.listen((m) => Effect.sync(() => void heard.push(m)), { all: true, hold: false, marks: false }),
      AgentLive,
    ),
  );
  const until = async (words: string) => {
    for (let i = 0; i < 400 && !text(heard).includes(words); i++) await Bun.sleep(25);
    expect(text(heard)).toContain(words);
  };
  return { heard, until, stop: () => Effect.runPromise(Fiber.interrupt(running)) };
}

const filesOnDisk = () =>
  readdirSync(join(home, "cache"))
    .map((f) => join(home, "cache", f))
    .filter((f) => statSync(f).isFile())
    .map((f) => readFileSync(f, "utf8"))
    .join("");

test("a listener shows a private message to its member and saves it closed, before anyone else reads", async () => {
  await s.ownerCh.send("hello all");
  const wren = listening(inside);
  await wren.until("hello all");
  const room = new OldRoom(s.ownerCh, s.roomId);
  await room.seal(ROOM_NAME, [pick(s.owner), pick(inside.id)]);
  const late = await room.letter(s.owner, LATE);
  await wren.until(LATE);
  const disk = filesOnDisk();
  for (const words of [LATE, ROOM_NAME]) expect(disk).not.toContain(words);
  expect(readCache(s.roomId).find((m) => m.seq === late)?.ev?.op).toBe("room.msg");
  await wren.stop();

  const pruned = await withoutTheFirst(1);
  for (let look = 0; look < 2; look++) {
    expect(text((await runAgent(readBy(outside).state())).messages)).not.toContain(LATE);
    expect(text((await runAgent(readBy(inside).state())).messages)).toContain(LATE);
  }
  expect(asides()).toEqual([]);
  expect(filesOnDisk()).not.toContain(LATE);
  rmSync(pruned, { recursive: true, force: true });
});

test("a listener outside a private room leaves no gap where its messages are", async () => {
  const room = await makeRoom();
  const finch = listening(outside);
  await finch.until("Water the plants");
  const late = await room.letter(s.owner, LATE);
  await s.ownerCh.send("dinner is ready");
  await finch.until("dinner is ready");
  await finch.stop();
  expect(text(finch.heard)).not.toContain(LATE);
  expect(readCache(s.roomId).find((m) => m.seq === late)?.ev?.op).toBe("room.msg");
  expect(text((await runAgent(readBy(inside).state())).messages)).toContain(LATE);
});

test("looking at an old private message doesn't stop the saved history from being trimmed", async () => {
  await s.ownerCh.send("hello all");
  const stray = await new OldRoom(s.ownerCh, s.roomId).letterWithoutSeal(s.owner, LETTER);
  await s.ownerCh.send("later");
  expect(await runAgent(s.ownerCh.fx.snapshotIfDue(1))).toBeGreaterThan(stray);
  await s.ownerCh.send("latest");
  const session = readBy(inside);
  const { messages, state } = await runAgent(session.state());
  expect(seqs(messages)).not.toContain(stray);
  expect(await runAgent(session.message(stray, messages, state))).toBeNull();
  const before = loadCache(s.roomId).base!.n;
  await chatter(850);
  await runAgent(session.state());
  expect(loadCache(s.roomId).base!.n).toBeGreaterThan(before);
});

test("a look at messages the relay dropped gives nothing newer in their place", async () => {
  await chatter(5);
  const pruned = await withoutTheFirst(3);
  expect(seqs(await inside.ch.page(0, 1))).toEqual([]);
  expect(seqs(await inside.ch.page(1, 3))).toEqual([4]);
  expect(seqs(await inside.ch.page(3, 10))).toEqual([4, 5]);
  rmSync(pruned, { recursive: true, force: true });
});

test("a private message below the relay's snapshot is shown to its member only", async () => {
  await s.ownerCh.send("hello all");
  await makeRoom();
  await chatter(3);
  expect(await runAgent(s.ownerCh.fx.snapshotIfDue(1))).toBeGreaterThan(0);
  await s.ownerCh.send("later");
  const { messages } = await inside.ch.history(0);
  const letter = messages.find((m) => m.body === LETTER)!.seq;
  const pruned = await withoutTheFirst(1);
  for (const [seat, seen] of [
    [outside, false],
    [inside, true],
    [outside, false],
  ] as const) {
    const session = readBy(seat);
    const { messages: held, state } = await runAgent(session.state());
    expect(seqs(held)).not.toContain(letter);
    expect((await runAgent(session.message(letter, held, state)))?.body === LETTER).toBe(seen);
  }
  expect(filesOnDisk()).not.toContain(LETTER);
  rmSync(pruned, { recursive: true, force: true });
});

test("a short relay takes no private room from its member: a gap", async () => {
  const { messages } = await sealedLater();
  await privateTextSeenBy(inside);
  await chatter(6);
  const pruned = await withoutTheFirst(messages.length + 2);
  expect((await inside.ch.history(0)).first).toBe(messages.length + 3);
  for (let look = 0; look < 2; look++) {
    expect(await privateTextSeenBy(outside)).toEqual([]);
    expect(await privateTextSeenBy(inside)).toContain(`log: ${LETTER}`);
  }
  rmSync(pruned, { recursive: true, force: true });
});

async function whileAnotherProcess(does: string, run: () => boolean): Promise<boolean> {
  const script = `
    import { appendFileSync, writeFileSync, renameSync } from "node:fs";
    import { withLock } from ${JSON.stringify(join(import.meta.dir, "../src/config/file.ts"))};
    const path = ${JSON.stringify(cacheFile())};
    withLock(path + ".lock", () => { console.log("held"); Bun.sleepSync(300); ${does} });`;
  const other = spawnOwned([process.execPath, "-e", script], { stdout: "pipe", env: { ...process.env, KIWI_HOME: home } });
  const reader = other.stdout.getReader();
  await reader.read();
  const done = run();
  expect(await other.exited).toBe(0);
  return done;
}

test("a replay that races another process's newer message or leave loses neither", async () => {
  await makeRoom();
  await privateTextSeenBy(inside);
  const { messages, head } = await outside.ch.history(0);
  const rows = readCache(s.roomId);
  expect(messages.length).toBeLessThan(rows.length);
  const replay = () => changeCache(s.roomId, { kind: "replay", head, messages: rows });
  const newer = { ...rows.at(-1)!, seq: head + 1, id: "newer", body: "written meanwhile" };
  expect(await whileAnotherProcess(`appendFileSync(path, ${JSON.stringify(`${JSON.stringify(newer)}\n`)}); writeFileSync(path + ".seq", "${head + 1}");`, replay)).toBe(false);
  expect(text(readCache(s.roomId))).toContain("written meanwhile");
  expect(await whileAnotherProcess(`renameSync(path, path + ".aside");`, replay)).toBe(false);
  expect(readFileSync(cacheFile(".aside"), "utf8")).toContain("written meanwhile");
});

test("nothing an older version saved just before a change is lost", async () => {
  await makeRoom();
  await s.ownerCh.send("later");
  const { messages } = await inside.ch.history(0);
  const roster = await runAgent(readBy(inside).members());
  const baseOf = (seen: readonly Message[]): FoldBase => {
    const kept: { base?: FoldBase } = {};
    fold([...seen], roster, Date.now(), null, null, null, (b) => void (kept.base = b));
    return kept.base!;
  };
  const saved = baseOf(messages.filter((m) => m.seq <= 2));
  expect(text(saved)).toContain(LETTER);
  const base = baseOf(publicView(messages));
  expect(base.n).toBeGreaterThan(saved.n);
  const rows = publicView(messages.slice(0, 1));
  const changes: (CacheChange | null)[] = [
    { kind: "replay", head: 1, messages: rows },
    { kind: "merge", messages: rows },
    { kind: "trim", base },
    { kind: "keepBase", base },
    { kind: "dropWrong", wrong: () => true },
    null,
  ];
  for (const change of changes)
    for (const [wrote, withBase] of [
      [messages, undefined],
      [messages, saved],
      [[], saved],
    ] as const) {
      rmSync(join(home, "cache"), { recursive: true, force: true });
      loadCache(s.roomId);
      appendCache(s.roomId, rows);
      olderVersionWrote(wrote, withBase);
      if (change) changeCache(s.roomId, change);
      else expect(clearOutgrown(s.roomId)).toBeNull();
      appendCache(s.roomId, publicView(messages));
      const left = loadCache(s.roomId);
      expect(text([left.log, left.base])).not.toContain(LETTER);
      expect(left.aside).toBe(true);
      const kept = asides().map((f) => readFileSync(join(home, "cache", f), "utf8"));
      expect(kept.join("")).toContain(LETTER);
      expect(changeCache(s.roomId, { kind: "replay", head: messages.length, messages: publicView(messages).filter((m) => m.seq > 2) })).toBe(false);
      expect(asides()).toHaveLength(kept.length);
    }
});
