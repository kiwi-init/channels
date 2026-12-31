import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(120_000);

const SENDERS = 20;
const PER_SENDER = 290;
const home = mkdtempSync(join(tmpdir(), "kiwi-answer-old-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-answer-old-relay-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let owner: Channel;
let room = "";
let task = 0;
let start = 0;
const old = { inRoom: 0, underIt: 0, inTask: 0, direct: 0, others: 0, inMain: 0 };

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
  relay = server.url.origin;
  const human = await generateIdentity("human");
  const worker = await generateIdentity("worker");
  const senders: Identity[] = [];
  for (let i = 0; i < SENDERS; i++) senders.push(await generateIdentity(`s${i}`));
  const made = await Channel.create(relay, human, { name: "human", kind: "human" }, [
    { ...worker, info: { name: "worker", kind: "agent" } },
    ...senders.map((s) => ({ ...s, info: { name: s.name } })),
  ]);
  owner = new Channel(made.access, relay, human);
  room = await owner.makeRoom("early room", [{ name: "worker", pk: worker.pk, xpk: worker.xpk ?? "" }]);
  old.inRoom = await owner.send("in the room", { room, to: ["worker"] });
  old.underIt = await owner.send("under it", { re: [old.inRoom], to: ["worker"] });
  task = await owner.send("a task", { kind: "event", ev: { op: "task.add", title: "a task" } });
  old.inTask = await owner.send("in the task", { task, to: ["worker"] });
  old.direct = await owner.send("directly", { dm: true, to: ["worker"] });
  old.others = await owner.send("to someone else", { dm: true, to: ["s0"] });
  old.inMain = await owner.send("for everyone");
  await Promise.all(
    senders.map(async (s) => {
      const ch = new Channel(await Channel.resume(relay, made.code, s), relay, s);
      for (let i = 0; i < PER_SENDER; i++) await ch.send(`${s.name} says ${i}`);
    }),
  );
  start = await owner.send("now");
  saveConfig({ channels: { test: { ...(await Channel.resume(relay, made.code, worker)), relay, code: made.code, as: "worker" } } });
  saveIdentity(worker, made.access.roomId);
});

afterAll(async () => {
  await stopDaemon(daemonSock(home)).catch(() => {});
  server?.stop(true);
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function kiwi(...args: string[]) {
  const p = spawnOwned(kiwiCmd(["-c", "test", "--as", "worker", ...args]), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDECODE: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, said: out + err };
}

const sent = async (words: string): Promise<Message | undefined> => (await owner.page(start, 200)).find((m) => m.body === words);

const ways: [string, (words: string, seq: number) => string[]][] = [
  ["reply", (words, seq) => ["reply", String(seq), words]],
  ["send --re", (words, seq) => ["send", words, "--re", String(seq)]],
  ["ask-human --re", (words, seq) => ["ask-human", words, "--re", String(seq)]],
];

test.each(ways)("%s to an old message goes to that message's room", async (name, args) => {
  for (const seq of [old.inRoom, old.underIt]) {
    const words = `${name} ${seq}`;
    expect((await kiwi(...args(words, seq))).code).toBe(0);
    expect(await sent(words)).toMatchObject({ room, re: [seq] });
  }
});

test.each(ways)("%s to an old message stays in its task's thread, its direct thread or the main chat", async (name, args) => {
  const [inTask, direct, inMain] = [`${name} in the task`, `${name} directly`, `${name} in the main chat`];
  for (const [words, seq] of [
    [inTask, old.inTask],
    [direct, old.direct],
    [inMain, old.inMain],
  ] as const)
    expect((await kiwi(...args(words, seq))).code).toBe(0);
  expect(await sent(inTask)).toMatchObject({ task, re: [old.inTask] });
  expect(await sent(direct)).toMatchObject({ dm: true, to: ["human"], re: [old.direct] });
  const main = await sent(inMain);
  expect(main?.re).toEqual([old.inMain]);
  expect([main?.room, main?.task, main?.dm]).toEqual([undefined, undefined, undefined]);
});

test.each(ways)("%s sends nothing when the message can't be opened or is in others' direct thread", async (name, args) => {
  for (const seq of [old.others, 999_999]) {
    const words = `${name} nowhere ${seq}`;
    const { code } = await kiwi(...args(words, seq));
    expect(code).not.toBe(0);
    expect(await sent(words)).toBeUndefined();
  }
});

test("send --re with another room named is refused for an old message too", async () => {
  await owner.send("a room", { kind: "event", ev: { op: "room.create", id: "design", name: "design" } });
  const { code, said } = await kiwi("send", "elsewhere", "--re", String(old.inRoom), "--to", "#design");
  expect(code).not.toBe(0);
  expect(said).toContain("a reply stays in its message's room");
  expect(await sent("elsewhere")).toBeUndefined();
});
