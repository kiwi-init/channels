import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { newRoomId } from "@kiwi/core/crypto.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import type { Event } from "@kiwi/core/protocol.ts";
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
let removed = 0;
let above = 0;
let below = 0;

const letter: Event = { op: "room.msg", room: newRoomId(), n: 1, iv: "AAAA", ct: "AAAA" };

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
  const owner = await generateIdentity("human");
  const reader = await generateIdentity("claude");
  const senders: Identity[] = [];
  for (let i = 0; i < SENDERS; i++) senders.push(await generateIdentity(`s${i}`));
  const made = await Channel.create(relay, owner, { name: "human" }, [{ ...reader, info: { name: "claude" } }, ...senders.map((s) => ({ ...s, info: { name: s.name } }))]);
  roomId = made.access.roomId;
  const ownerCh = new Channel(made.access, relay, owner);
  await ownerCh.send("early task", { kind: "event", ev: { op: "task.add", title: "a task from early on" } });
  await ownerCh.send("charter", { kind: "event", ev: { op: "charter.set", text: "the charter from early on" } });
  earlyLetter = await ownerCh.send("", { kind: "event", ev: letter });
  above = await ownerCh.send("what it answered");
  removed = await ownerCh.send("said by mistake", { re: [above] });
  below = await ownerCh.send("an answer to it", { re: [removed] });
  await ownerCh.send(`deleted #${removed}`, { kind: "event", ev: { op: "msg.delete", seq: removed } });
  await Promise.all(
    senders.map(async (s) => {
      const ch = new Channel(await Channel.resume(relay, made.code, s), relay, s);
      for (let i = 0; i < PER_SENDER; i++) await ch.send(`${s.name} says ${i}`);
    }),
  );
  await ownerCh.send("late task", { kind: "event", ev: { op: "task.add", title: "a task from late on" } });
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
  expect(await kiwi(["log", "-n", "3"])).toContain("says 113");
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

test("a removed message stays removed after trimming, in every form of show", async () => {
  await kiwi(["status"]);
  for (const flags of [[], ["--json"], ["--raw"]]) {
    const said = await kiwi(["show", String(removed), ...flags]);
    expect(said).toContain("[deleted]");
    expect(said).not.toContain("said by mistake");
  }
  for (const seq of [above, below]) {
    const said = await kiwi(["show", String(seq)]);
    expect(said).toContain("[deleted]");
    expect(said).not.toContain("said by mistake");
  }
});
