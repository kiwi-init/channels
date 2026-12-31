import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personaOf, type Persona } from "@kiwi/core/personality.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import { fold, rosterOf, type FoldBase } from "@kiwi/core/state.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { joinAgent, joinDevice, kiwiCmd, pairComputer, setupChannel, type OwnerSetup } from "./owner.ts";

setDefaultTimeout(120_000);

const FILLERS = 5_600;
const AT_ONCE = 40;
const home = mkdtempSync(join(tmpdir(), "kiwi-old-question-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-old-question-relay-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

const preset = (role: Persona["role"]): Persona => personaOf(PRESETS.find((p) => p.role === role)!);

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let s: OwnerSetup;
let start = 0;
let task = 0;
let phone = "";
const old = { direct: 0, question: 0, closed: 0, waits: 0, ask: 0, underAsk: 0, request: 0, comment: 0, under: 0, listed: 0 };

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
  relay = server.url.origin;
  s = await setupChannel(relay, { ownerName: "human" });
  const computer = await pairComputer(s.person);
  const worker = await joinAgent(s, "worker", computer, { persona: preset("builder") });
  await joinAgent(s, "puma", computer, { persona: preset("lead") });
  phone = (await joinDevice(s, s.person, "human")).id.name;
  await s.ownerCh.send("a room", { kind: "event", ev: { op: "room.create", id: "design", name: "design" } });
  task = await s.ownerCh.send("a task", { kind: "event", ev: { op: "task.add", title: "a task" } });
  old.waits = await s.ownerCh.send("it waits", { kind: "event", ev: { op: "task.wait", task, reason: "a key" } });
  old.direct = await s.ownerCh.send("which one do you need?", { dm: true, to: ["worker"] });
  old.question = await s.ownerCh.send("ready?", { kind: "ask", dm: true, to: ["worker"] });
  old.closed = await s.ownerCh.send("closed", { kind: "event", ev: { op: "ask.close", ask: old.question } });
  old.ask = await s.ownerCh.send("tidy the board, please");
  await s.ownerCh.send("a task", { kind: "event", re: [old.ask], ev: { op: "task.add", title: "tidy the board" } });
  old.underAsk = await worker.ch.send("on it", { re: [old.ask] });
  old.request = await s.ownerCh.send("a list, please");
  const v = await s.ownerCh.send("", { kind: "event", ev: { op: "spec.set", ask: old.request, text: "# A list\n\n## Done when\n- [ ] it is there" } });
  await s.ownerCh.send("", { kind: "event", ev: { op: "spec.approve", ask: old.request, v } });
  old.comment = await s.ownerCh.send("flat ones only", { re: [old.request] });
  old.under = await s.ownerCh.send("and round ones?", { re: [old.comment] });
  for (let i = 0; i < 100; i++) old.listed = await s.ownerCh.send(`more ${i}`, { re: [old.request] });
  for (let i = 0; i < FILLERS; i += AT_ONCE) await Promise.all(Array.from({ length: AT_ONCE }, (_, k) => s.ownerCh.send(`line ${i + k}`)));
  start = await s.ownerCh.send("now");
  saveConfig({ channels: { test: { ...worker.ch.access, relay, code: s.code, as: "worker" } } });
  saveIdentity(worker.id, s.roomId);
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

const sent = async (words: string): Promise<Message | undefined> => (await s.ownerCh.page(start, 200)).find((m) => m.body === words);

test("ask-human --re to a person's old direct message goes to that person, who has two seats, and not to the Lead", async () => {
  expect(phone).not.toBe("human");
  expect((await kiwi("ask-human", "the blue one", "--re", String(old.direct))).code).toBe(0);
  expect(await sent("the blue one")).toMatchObject({ dm: true, to: ["human"], esc: true, re: [old.direct] });
});

test("an answer to an old closed question stays in the direct thread of that question", async () => {
  expect((await kiwi("send", "it was ready", "--re", String(old.closed))).code).toBe(0);
  expect(await sent("it was ready")).toMatchObject({ dm: true, to: ["human"], re: [old.closed] });
});

test("an answer to an old event outside any thread goes to the main chat, or to the room named", async () => {
  expect((await kiwi("send", "the key is here", "--re", String(old.waits))).code).toBe(0);
  const main = await sent("the key is here");
  expect(main?.re).toEqual([old.waits]);
  expect([main?.room, main?.task, main?.dm]).toEqual([undefined, undefined, undefined]);
  expect((await kiwi("send", "the key is drawn", "--re", String(old.waits), "--to", "#design")).code).toBe(0);
  expect(await sent("the key is drawn")).toMatchObject({ room: "design", re: [old.waits] });
});

test("an answer to a recent event goes to the room named too", async () => {
  const waits = await s.ownerCh.send("it waits again", { kind: "event", ev: { op: "task.wait", task, reason: "a lock" } });
  expect((await kiwi("send", "the lock is drawn", "--re", String(waits), "--to", "#design")).code).toBe(0);
  expect(await sent("the lock is drawn")).toMatchObject({ room: "design", re: [waits] });
});

type Landed = [unknown, string | undefined, string | undefined];

async function landed(words: string): Promise<Landed[]> {
  const { messages } = await s.ownerCh.history(0);
  const { seq } = messages.findLast((m) => m.body.includes(words))!;
  const roster = rosterOf(await s.ownerCh.members());
  const kept: { base?: FoldBase } = {};
  const early = messages.filter((m) => m.seq <= start);
  fold(early, roster, Date.now(), null, null, null, (base) => void (kept.base = base));
  const packed = fold(messages.slice(early.length), roster, Date.now(), null, null, kept.base);
  expect(packed.placeOf.has(old.request)).toBe(false);
  return [fold(messages, roster, Date.now()), packed].map((state) => [state.placeOf.get(seq), state.roomOf.get(seq), state.rejected.get(seq)]);
}

test("an answer to an old request of a spec or a comment on it, listed or not, lands in the spec's room", async () => {
  const there: Landed = [{ kind: "main" }, `spec:${old.request}`, undefined];
  for (const seq of [old.request, old.comment, old.under, old.listed]) {
    for (const way of [
      ["send", "--re", String(seq)],
      ["reply", String(seq)],
      ["ask-human", "--re", String(seq)],
    ]) {
      const words = `${way.join(" ")} yes`;
      expect(await kiwi(...way, words)).toMatchObject({ code: 0 });
      expect([words, await landed(words)]).toEqual([words, [there, there]]);
    }
  }
});

test("an answer that says where it went names the room of the old message", async () => {
  expect((await kiwi("send", "--re", String(old.comment), "said")).said).toContain(` in #spec-${old.request}`);
});

test("a task is filed under an old answer to an old request, as the saved places know the request above it", async () => {
  const { said, code } = await kiwi("task", "add", "follow up", "--ask", String(old.underAsk));
  expect(said).toContain("added T");
  expect(code).toBe(0);
  const { messages } = await s.ownerCh.history(0);
  const filed = fold(messages, rosterOf(await s.ownerCh.members()), Date.now()).tasks;
  expect([...filed.values()].find((t) => t.title === "follow up")?.ask).toBe(old.ask);
  const plain = await kiwi("task", "add", "nothing above it", "--ask", String(old.closed));
  expect(plain.code).not.toBe(0);
});
