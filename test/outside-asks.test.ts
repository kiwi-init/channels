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
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(120_000);

const PRIVATE = "is the spare key under the blue pot?";
const HIDDEN = "from a room you are not in";
const SEATS = ["lead", "wren", "finch"];
const home = mkdtempSync(join(tmpdir(), "kiwi-outside-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-outside-relay-"));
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

test("a question asked in a members-only room keeps its words there: others see its number in status, the brief and ask-human", async () => {
  const wren = new Channel(owner.access, owner.relay, ids[1]!);
  const room = await owner.makeRoom("spare keys", [pick(ids[1])]);
  await owner.history(0);
  const task = await owner.send("", { ev: { op: "task.add", title: "Lock the door", owner: "finch" } });
  const forAll = await owner.send(PRIVATE, { room, kind: "ask" });
  await wren.history(0);
  const open = await wren.send(PRIVATE, { room, kind: "ask", esc: true, to: ["jon"], holds: [task] });
  await Promise.all(SEATS.map((name) => kiwi(name, "listen", "--now")));

  const inside = await kiwi("wren", "status");
  expect(inside.out).toContain(`#${forAll} jon: ${PRIVATE}`);
  const lead = await kiwi("lead", "status");
  const brief = await opening("lead");
  const finch = await kiwi("finch", "status");
  const stopped = await kiwi("finch", "ask-human", "--holds", `T${task}`, "Which lock?");
  const second = await kiwi("finch", "ask-human", "--also", "--holds", `T${task}`, "Which lock?");
  for (const seq of [forAll, open]) {
    expect(lead.out).toContain(`  #${seq} ${HIDDEN}\n`);
    expect(brief).toContain(`#${seq} question ${HIDDEN}`);
  }
  expect(lead.out).not.toContain("waiting on you");
  expect(finch.out).not.toMatch(/waiting on you|asked of people by others/);
  expect([stopped.code, stopped.out.trim()]).toEqual([1, `already open on T${task}: #${open} ${HIDDEN}`]);
  expect(second.out).toContain(`also open on T${task}: #${open} ${HIDDEN}\n`);

  await owner.send("no, it is blue pot number two", { room, re: [open] });
  const decided = await kiwi("finch", "ask-human", "--also", "--holds", `T${task}`, "Which door?");
  expect(decided.out).toContain(`decided before on this work: #${open} ${HIDDEN}\n`);
  expect(
    [lead, finch, stopped, second, decided]
      .map((r) => r.out + r.err)
      .concat(brief)
      .filter((text) => /blue pot|spare keys/.test(text)),
  ).toEqual([]);
});
