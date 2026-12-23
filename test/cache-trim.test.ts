import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import type { Event, Message } from "@kiwi/core/protocol.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { cachePath } from "../src/config/cache.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { cachedLog } from "./home-state.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(240_000);

const SENDERS = 14;
const PER_SENDER = 114;
const home = mkdtempSync(join(tmpdir(), "kiwi-cache-trim-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-cache-trim-relay-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let roomId = "";
let earlyLetter = 0;
let lateLetter = 0;
type Changed = { removed: number; edit: number; above: number; below: number; kept: number; keptEdit: number };
let ownerCh: Channel;
let early: Changed;
let late: Changed;

const letter: Event = { op: "room.msg", room: newRoomId(), n: 1, iv: "AAAA", ct: "AAAA" };

async function changed(ch: Channel): Promise<Changed> {
  const edited = async (seq: number, body: string) => ch.send(`edited #${seq}`, { kind: "event", ev: { op: "msg.edit", seq, body } });
  const above = await ch.send("what it answered");
  const removed = await ch.send("said by mistake", { re: [above], imgs: [{ name: "mistake.png", mime: "image/png", data: "QUJD" }] });
  const below = await ch.send("an answer to it", { re: [removed] });
  const edit = await edited(removed, "said by mistake, twice");
  await ch.send(`deleted #${removed}`, { kind: "event", ev: { op: "msg.delete", seq: removed } });
  const kept = await ch.send("first words");
  const keptEdit = await edited(kept, "better words");
  return { removed, edit, above, below, kept, keptEdit };
}

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
  const owner = await generateIdentity("human");
  const reader = await generateIdentity("claude");
  const senders: Identity[] = [];
  for (let i = 0; i < SENDERS; i++) senders.push(await generateIdentity(`s${i}`));
  const made = await Channel.create(relay, owner, { name: "human" }, [{ ...reader, info: { name: "claude" } }, ...senders.map((s) => ({ ...s, info: { name: s.name } }))]);
  roomId = made.access.roomId;
  ownerCh = new Channel(made.access, relay, owner);
  await ownerCh.send("early task", { kind: "event", ev: { op: "task.add", title: "a task from early on" } });
  await ownerCh.send("charter", { kind: "event", ev: { op: "charter.set", text: "the charter from early on" } });
  earlyLetter = await ownerCh.send("", { kind: "event", ev: letter });
  early = await changed(ownerCh);
  await Promise.all(
    senders.map(async (s) => {
      const ch = new Channel(await Channel.resume(relay, made.code, s), relay, s);
      for (let i = 0; i < PER_SENDER; i++) await ch.send(`${s.name} says ${i}`);
    }),
  );
  await ownerCh.send("late task", { kind: "event", ev: { op: "task.add", title: "a task from late on" } });
  late = await changed(ownerCh);
  lateLetter = await ownerCh.send("", { kind: "event", ev: letter });
  await ownerCh.send("the last word");
  saveConfig({ channels: { test: { ...(await Channel.resume(relay, made.code, reader)), relay, code: made.code, as: "claude" } } });
  saveIdentity(reader, roomId);
});

afterAll(async () => {
  await stopDaemon(daemonSock(home)).catch(() => {});
  server?.stop(true);
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function ran(args: string[]) {
  const p = spawnOwned(kiwiCmd(["-c", "test", "--as", "claude", ...args]), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDECODE: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function kiwi(args: string[]): Promise<string> {
  const { code, out, err } = await ran(args);
  if (code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${code}: ${err}`);
  return out;
}

const lines = () => cachedLog(home, roomId, cachePath(roomId)).lines;

test("a long cache is trimmed to its newest messages above a local fold base, and the channel folds the same from it", async () => {
  const tasks = await kiwi(["task", "--all"]);
  const charter = (JSON.parse(await kiwi(["status", "--json"])) as { charter: unknown }).charter;
  expect(tasks).toContain("a task from early on");
  expect(tasks).toContain("a task from late on");
  expect(charter).toBe("the charter from early on");
  expect(cachedLog(home, roomId, cachePath(roomId)).base).toBe(true);
  expect(lines()).toBeLessThanOrEqual(320);
  expect(await kiwi(["task", "--all"])).toBe(tasks);
  expect((JSON.parse(await kiwi(["status", "--json"])) as { charter: unknown }).charter).toBe(charter);
  expect(await kiwi(["log", "-n", "3"])).toContain("the last word");
});

test("a message that can't be shown gives the same words and exit code, whatever the reason", async () => {
  await kiwi(["status"]);
  for (const flags of [[], ["--json"], ["--raw"]]) {
    const seen = new Set<string>();
    for (const seq of [earlyLetter, lateLetter, 999_999]) {
      const { code, out, err } = await ran(["show", String(seq), ...flags]);
      expect(code).not.toBe(0);
      expect(out + err).toContain(`#${seq} can't be shown here`);
      seen.add(JSON.stringify([code, out, err]).replaceAll(`#${seq}`, "#N"));
    }
    expect([...seen]).toHaveLength(1);
  }
});

test("a removed message stays removed before and after trimming, in its edit, its thread and every form of show", async () => {
  await kiwi(["status"]);
  for (const at of [early, late]) {
    for (const flags of [[], ["--json"], ["--raw"]]) {
      const show = (seq: number) => kiwi(["show", String(seq), ...flags]);
      const [removed, edit, above, below] = [await show(at.removed), await show(at.edit), await show(at.above), await show(at.below)];
      expect(removed).toContain("[deleted]");
      for (const said of [removed, edit, above, below]) expect(said).not.toContain("said by mistake");
      if (flags[0] === "--raw") continue;
      expect(edit).toContain("[deleted]");
      expect(await show(at.keptEdit)).toContain("better words");
    }
    expect(await kiwi(["show", String(at.above)])).toContain("[deleted]");
    expect(await kiwi(["show", String(at.below)])).toContain("[deleted]");
    expect(await kiwi(["show", String(at.kept)])).toContain("better words");
  }
});

function expectKept(said: string): void {
  for (const gone of ["said by mistake", "mistake.png"]) expect(said).not.toContain(gone);
  expect(said).toContain("[deleted]");
}

test("the log, the unread messages and a query show no text of a removed message or its edits", async () => {
  await kiwi(["listen", "--now"]);
  const at = await changed(ownerCh);
  const log = await kiwi(["log", "--all", "-n", "2000"]);
  expectKept(log);
  expect(log).toContain("better words");
  for (const args of [
    ["log", "--all", "-n", "60", "--json"],
    ["listen", "--now", "--all", "--json"],
  ]) {
    const said = await kiwi(args);
    expectKept(said);
    const rows = said
      .trim()
      .split("\n")
      .flatMap((line) => JSON.parse(line) as Message | Message[]);
    const row = (seq: number) => rows.find((m) => m.seq === seq);
    expect(row(at.removed)?.body).toBe("[deleted]");
    expect(row(at.edit)?.ev).toMatchObject({ op: "msg.edit", seq: at.removed, body: "[deleted]" });
    expect(row(at.kept)?.body).toBe("first words");
    expect(row(at.keptEdit)?.ev).toMatchObject({ op: "msg.edit", seq: at.kept, body: "better words" });
  }
  expectKept(await kiwi(["query", `select body from messages where seq = ${late.removed}`]));
});

test("a listener that finds messages already removed hands on none of their text", async () => {
  await kiwi(["listen", "--now"]);
  await changed(ownerCh);
  await kiwi(["status"]);
  const said = await kiwi(["listen", "--once", "--all", "--timeout", "30s"]);
  expectKept(said);
  expect(said).toContain("better words");
});

test("a webhook gets no text or file name of a removed message, and an edit that stands whole", async () => {
  await kiwi(["listen", "--now"]);
  const at = await changed(ownerCh);
  await kiwi(["status"]);
  const posts: { seq: number; text: string; images: string[] }[] = [];
  const done = Promise.withResolvers<void>();
  const hook = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const post = (await req.json()) as (typeof posts)[number];
      posts.push(post);
      if (post.seq === at.keptEdit) done.resolve();
      return new Response("ok");
    },
  });
  const watch = spawnOwned(kiwiCmd(["-c", "test", "--as", "claude", "listen", "--all", "--webhook", `http://127.0.0.1:${hook.port}/`]), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDECODE: "" },
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    await done.promise;
  } finally {
    watch.kill();
    await watch.exited;
    hook.stop(true);
  }
  expectKept(JSON.stringify(posts));
  expect(posts.find((p) => p.seq === at.removed)).toMatchObject({ text: "[deleted]", images: [] });
  expect(posts.find((p) => p.seq === at.edit)?.text).toContain("[deleted]");
  expect(posts.find((p) => p.seq === at.keptEdit)?.text).toContain("better words");
});
