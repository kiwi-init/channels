import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(60_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-main-reply-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-main-reply-relay-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let owner: Channel;
let inMain = 0;
let inTask = 0;
let task = 0;

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
  const human = await generateIdentity("human");
  const worker = await generateIdentity("worker");
  const made = await Channel.create(relay, human, { name: "human", kind: "human" }, [{ ...worker, info: { name: "worker", kind: "agent" } }]);
  owner = new Channel(made.access, relay, human);
  await owner.send("main chat", { kind: "event", ev: { op: "main.lead.set", on: true } });
  inMain = await owner.send("@worker how is it going?", { to: ["worker"] });
  task = await owner.send("a task", { kind: "event", ev: { op: "task.add", title: "a task" } });
  inTask = await owner.send("and here?", { task, to: ["worker"] });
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

test("a reply the main chat doesn't take is refused before it is posted, and says where to answer", async () => {
  const before = (await owner.page(inTask, 100)).length;
  const { code, said } = await kiwi("reply", String(inMain), "going well");
  expect(said).not.toContain("sent #");
  expect(code).not.toBe(0);
  expect(said).toContain("nothing was sent");
  expect(said).toContain("the task's thread");
  expect((await owner.page(inTask, 100)).length).toBe(before);
});

test("both commands the refusal names reach the asker", async () => {
  const { said } = await kiwi("reply", String(inMain), "going well");
  const named = [...said.matchAll(/kiwi send --to (\S+) "…"/g)].map((m) => m[1]!);
  expect(named).toEqual(["T7", "@human"]);
  for (const to of [`T${task}`, named[1]!]) {
    const sent = await kiwi("send", "--to", to, `going well, ${to}`);
    expect(sent.said).toContain("sent #");
    expect(sent.code).toBe(0);
    const seq = /sent #(\d+)/.exec(sent.said)?.[1] ?? "";
    expect((await kiwi("show", seq)).said).toContain(`going well, ${to}`);
  }
});

test("a reply in a task's thread still goes out", async () => {
  const { code, said } = await kiwi("reply", String(inTask), "here too");
  expect(said).toContain("sent #");
  expect(code).toBe(0);
});

test("a reply from the owner still goes out in the main chat", async () => {
  const seq = await owner.send("thanks", { re: [inMain] });
  expect((await kiwi("show", String(seq))).said).toContain("thanks");
});

test("a reply stays in the task's thread when the one answering it already wrote in the main chat too", async () => {
  const asked = await owner.send("who knows the login?", { task });
  const slot = { name: `re:${asked}`, ttl: 600_000 };
  await owner.send("answering", { kind: "event", ev: { op: "fact.set", key: `answering #${asked}`, value: "human", ttl: 600 }, slot });
  const both = await owner.send("both of these", { re: [inMain, asked] });
  const { code, said } = await kiwi("reply", String(asked), "I know it");
  expect(code).toBe(0);
  const seq = Number(/sent #(\d+)/.exec(said)?.[1]);
  const [mine] = (await owner.page(seq - 1, 1)) as { re?: number[] }[];
  expect(seq).toBeGreaterThan(both);
  expect(mine?.re).toEqual([asked]);
  expect((await kiwi("show", String(seq))).said).toContain("I know it");
});

test("a reply goes under an answer in the same thread", async () => {
  const asked = await owner.send("who tests it?", { task });
  const slot = { name: `re:${asked}`, ttl: 600_000 };
  const answer = await owner.send("I do", { re: [asked], slot });
  const { said } = await kiwi("reply", String(asked), "me too");
  expect(said).toContain(`first (#${answer}): yours went under that answer`);
  const seq = Number(/sent #(\d+)/.exec(said)?.[1]);
  expect((await kiwi("show", String(seq))).said).toContain("me too");
});

test("a reply stays under its message when the answer before it was refused", async () => {
  const asked = await owner.send("who knows?", { task });
  const slot = { name: `re:${asked}`, ttl: 600_000 };
  await owner.send("invalid escalation", { re: [asked], esc: true, to: ["worker"], slot });
  const { code, said } = await kiwi("reply", String(asked), "valid task response");
  expect(code).toBe(0);
  const seq = Number(/sent #(\d+)/.exec(said)?.[1]);
  const [mine] = (await owner.page(seq - 1, 1)) as { re?: number[] }[];
  expect(mine?.re).toEqual([asked]);
  expect((await kiwi("show", String(seq))).said).toContain("valid task response");
});
