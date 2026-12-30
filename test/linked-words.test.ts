import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { REENTRY_MAX, reentryText } from "@kiwi/core/reentry.ts";
import { AgentSession, runAgent } from "../src/agent.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { OldRoom } from "./old-rooms.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(120_000);

const PRIVATE = "the spare key is under the blue pot";
const FIX = `Not green, blue.\n\n- only the door\n${"and take your time, ".repeat(30)}`.trim();
const SEATS = ["lead", "wren", "finch"];
const home = mkdtempSync(join(tmpdir(), "kiwi-linked-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-linked-relay-"));
const was = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let owner: Channel;
let me: Identity;
let ids: Identity[];
let code: string;

const pick = (id: Identity | undefined) => {
  if (!id?.xpk) throw new Error("no exchange key");
  return { name: id.name, pk: id.pk, xpk: id.xpk };
};

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: OPEN_POLICY });
  const relay = server.url.origin;
  me = await generateIdentity("jon");
  ids = await Promise.all(SEATS.map((name) => generateIdentity(name)));
  const made = await Channel.create(
    relay,
    me,
    { name: "jon", kind: "human" },
    ids.map((id) => ({ ...id, info: { name: id.name } })),
  );
  owner = new Channel(made.access, relay, me);
  code = made.code;
  await owner.send("", { ev: { op: "role.set", member: "lead", role: "Lead" } });
  const seats = await Promise.all(ids.map(async (id) => [id.name, { ...(await Channel.resume(relay, made.code, id)), relay, code: made.code, as: id.name }] as const));
  saveConfig({ channels: Object.fromEntries(seats) });
  ids.forEach((id) => saveIdentity(id, made.access.roomId));
  await Promise.all(SEATS.map((name) => kiwi(name, "listen", "--now")));
});

afterAll(async () => {
  await stopDaemon(daemonSock(home)).catch(() => {});
  server?.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function opening(name: string): Promise<string> {
  const id = ids.find((i) => i.name === name);
  if (!id) throw new Error(`no seat ${name}`);
  const session = new AgentSession(name, { ...owner.access, relay: owner.relay, code }, id, () => {});
  const { state, messages } = await runAgent(session.state());
  return reentryText(state, name, Date.now(), REENTRY_MAX, "kiwi", await runAgent(session.startMessages(messages, state))) ?? "";
}

async function kiwi(as: string, ...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const p = spawnOwned(kiwiCmd(["-c", as, "--as", as, ...args]), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, CLAUDECODE: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { out, err, code: await p.exited };
}

const shown = (text: string) => text.replaceAll("\n  │ ", "\n");
const linkOf = async (task: number) => (await owner.history(0)).messages.filter((m) => m.ev?.op === "task.update" && m.ev.task === task && "link" in m.ev);

test("the lead links a person's message: only its number is shared, and the owner is woken and reads it in full", async () => {
  const task = await owner.send("", { ev: { op: "task.add", title: "Paint the shed", owner: "wren" } });
  const fix = await owner.send(FIX);
  await kiwi("wren", "listen", "--now");
  await kiwi("finch", "listen", "--now");

  const linked = await kiwi("lead", "task", "link", `T${task}`, String(fix));
  expect(linked.out).toBe(`linked #${fix} to T${task}: wren is told and reads it in full\n`);
  const [event] = await linkOf(task);
  expect(event?.ev).toMatchObject({ op: "task.update", task, link: fix });
  expect(JSON.stringify(event)).not.toContain("only the door");

  const woken = await kiwi("wren", "listen", "--now", "--for-me");
  expect(woken.out).toContain(`linked #${fix} to T${task}`);
  expect(woken.out).toContain(`a person wrote #${fix} by `);
  expect(shown(woken.out)).toContain(FIX);
  expect((await kiwi("finch", "listen", "--now", "--for-me")).out).toBe("");
  expect(shown((await kiwi("wren", "task", "show", `T${task}`)).out)).toContain(FIX);
  const json = JSON.parse((await kiwi("wren", "task", "show", `T${task}`, "--json")).out) as { links: number[]; words: { later: { seq: number; text: string }[] } };
  expect(json.links).toEqual([fix]);
  expect(json.words.later.find((w) => w.seq === fix)?.text).toBe(FIX);
});

test("only a person or the lead links, and only what a person wrote", async () => {
  const task = await owner.send("", { ev: { op: "task.add", title: "Sweep the floor", owner: "wren" } });
  const wish = await owner.send("the corners too");
  const said = await kiwi("finch", "send", "an agent's idea");
  const idea = /#(\d+)/.exec(said.out)?.[1] ?? "";
  const refused = await Promise.all([
    kiwi("wren", "task", "link", `T${task}`, String(wish)),
    kiwi("lead", "task", "link", `T${task}`, idea),
    kiwi("lead", "task", "link", `T${task}`, String(task)),
    kiwi("lead", "task", "link", `T${task}`, "99999"),
    kiwi("lead", "task", "link", `T${task}`, "soon"),
  ]);
  expect(refused.map((r) => r.code)).toEqual([1, 1, 1, 1, 1]);
  expect(refused.map((r) => r.err)).toEqual([
    expect.stringContaining(`only a person or the lead links a message to T${task}: ask the lead to link #${wish}`),
    expect.stringContaining(`#${idea} isn't a person's message`),
    expect.stringContaining(`there is no message #${task} you can open`),
    expect.stringContaining("there is no message #99999 you can open"),
    expect.stringContaining("usage: kiwi task link T7 N"),
  ]);
  expect(await linkOf(task)).toEqual([]);

  await kiwi("wren", "listen", "--now");
  await owner.send("", { to: ["wren"], ev: { op: "task.update", task, link: Number(idea) } });
  await owner.send("", { to: ["wren"], ev: { op: "task.update", task, link: task } });
  const told = [await kiwi("wren", "listen", "--now", "--for-me"), await kiwi("wren", "task", "show", `T${task}`)];
  for (const { out } of told) {
    expect(out).toContain(`linked #${idea} by finch`);
    expect(out).toContain(`linked #${task} by jon`);
    expect(out).toContain("isn't a person's message");
    expect(out).not.toContain("a person wrote");
    expect(out).not.toContain("an agent's idea");
  }
});

test("a private correction is read by the agent that can open it, and by nobody the task moves to on the same computer (#768)", async () => {
  const room = new OldRoom(owner, owner.access.roomId);
  await room.seal("party planning", [pick(me), pick(ids[0]), pick(ids[1])]);
  const letter = await room.letter(me, PRIVATE);
  const task = await owner.send("", { ev: { op: "task.add", title: "Water the plants", owner: "wren" } });
  await Promise.all(SEATS.map((name) => kiwi(name, "listen", "--now")));

  expect((await kiwi("lead", "task", "link", `T${task}`, String(letter))).out).toContain("wren is told and reads it in full");
  expect((await kiwi("wren", "listen", "--now", "--for-me")).out).toContain(PRIVATE);
  expect((await kiwi("wren", "task", "show", `T${task}`)).out).toContain(PRIVATE);

  await owner.send("", { to: ["finch"], ev: { op: "task.update", task, owner: "finch" } });
  const again = await kiwi("lead", "task", "link", `T${task}`, String(letter));
  expect(again.out).toContain(`linked #${letter} to T${task}, but finch isn't in its room #party planning and gets only the number`);

  const wake = await kiwi("finch", "listen", "--now", "--for-me");
  await stopDaemon(daemonSock(home)).catch(() => {});
  const after = [await kiwi("finch", "task", "show", `T${task}`), await kiwi("finch", "task", "start", `T${task}`), await kiwi("finch", "task"), await kiwi("finch", "log", "-n", "50")];
  expect(wake.out).toContain(`#${letter} can't be opened here`);
  expect(after[0]?.out).toContain(`#${letter} can't be opened here`);
  const start = await opening("finch");
  expect(start).toContain(`#${letter} can't be opened here`);
  expect(
    [wake, ...after]
      .map((r) => r.out + r.err)
      .concat(start)
      .filter((text) => /blue pot|party planning/.test(text)),
  ).toEqual([]);
  expect((await kiwi("wren", "task", "show", `T${task}`)).out).toContain(PRIVATE);
});

test("a linked message that can't be opened says neither who wrote it nor that it was deleted", async () => {
  const wren = ids[1]!;
  const theirs = new Channel(owner.access, owner.relay, wren);
  const room = new OldRoom(owner, owner.access.roomId);
  await room.seal("party planning", [pick(me), pick(wren), pick(ids[0])]);
  const letter = await room.letter(wren, PRIVATE, theirs);
  const gone = await room.letter(me, PRIVATE);
  await room.change(me, { op: "msg.delete", seq: gone });
  const task = await owner.send("", { ev: { op: "task.add", title: "Feed the cat", owner: "finch" } });
  await Promise.all(SEATS.map((name) => kiwi(name, "listen", "--now")));
  await Promise.all([letter, gone].map((link) => owner.send("", { to: ["finch"], ev: { op: "task.update", task, link } })));

  const outside = [await kiwi("finch", "listen", "--now", "--for-me"), await kiwi("finch", "task", "show", `T${task}`)];
  for (const { out } of outside) {
    for (const seq of [letter, gone]) expect(out).toContain(`linked #${seq} can't be opened here`);
    expect(out).not.toMatch(/by wren|deleted|blue pot|party planning/);
  }
  const inside = (await kiwi("lead", "task", "show", `T${task}`)).out;
  expect(inside).toContain(`linked #${letter} by wren isn't a person's message`);
  expect(inside).toMatch(new RegExp(`#${gone} by jon.* was deleted`));
});

test("a message of a members-only room reaches an owner outside it as a number, though their computer holds the words", async () => {
  const room = await owner.makeRoom("spare keys", [pick(ids[0]), pick(ids[1])]);
  await owner.history(0);
  const said = await owner.send(PRIVATE, { room });
  const under = await owner.send(PRIVATE, { room, re: [said] });
  const task = await owner.send("", { to: ["finch"], ev: { op: "task.add", title: "Lock the door", owner: "finch" } });
  const asked = await owner.send("", { to: ["finch"], re: [said], ev: { op: "task.add", title: "Find the key", owner: "finch" } });
  await Promise.all(SEATS.map((name) => kiwi(name, "listen", "--now")));

  const told = await kiwi("lead", "task", "link", `T${task}`, String(said));
  expect(told.out).toContain(`linked #${said} to T${task}, but finch isn't in its room #spare keys and gets only the number`);
  await kiwi("lead", "task", "link", `T${task}`, String(under));
  const wake = await kiwi("finch", "listen", "--now", "--for-me");
  await stopDaemon(daemonSock(home)).catch(() => {});
  const [show, start, request, json, tasks] = [
    await kiwi("finch", "task", "show", `T${task}`),
    await kiwi("finch", "task", "start", `T${task}`),
    await kiwi("finch", "task", "show", `T${asked}`),
    await kiwi("finch", "task", "show", `T${task}`, "--json"),
    await kiwi("finch", "task"),
  ];
  for (const { out } of [wake, show, start]) for (const seq of [said, under]) expect(out).toContain(`linked #${seq} is from a room you are not in`);
  expect(request.out).toContain(`request #${said} is from a room you are not in`);
  expect(JSON.parse(json.out).words.later).toEqual([said, under].map((seq) => ({ kind: "outside", seq })));
  const brief = await opening("finch");
  for (const seq of [said, under]) expect(brief).toContain(`linked #${seq} is from a room you are not in`);
  expect(
    [wake, show, start, request, json, tasks]
      .map((r) => r.out + r.err)
      .concat(brief)
      .filter((text) => /blue pot|spare keys/.test(text)),
  ).toEqual([]);

  await owner.send("", { to: ["wren"], ev: { op: "task.update", task, owner: "wren" } });
  await kiwi("wren", "listen", "--now");
  expect((await kiwi("wren", "task", "show", `T${task}`)).out).toContain(PRIVATE);
});
