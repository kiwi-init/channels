import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { fold, rosterOf } from "@kiwi/core/state.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(60_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-answer-lands-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-answer-lands-relay-"));
const prevHome = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let owner: Channel;
let worker: Identity;
let wren: Identity;

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, devNoRateLimits: true });
  relay = server.url.origin;
  const human = await generateIdentity("human");
  worker = await generateIdentity("worker");
  wren = await generateIdentity("wren");
  const made = await Channel.create(relay, human, { name: "human", kind: "human" }, [
    { ...worker, info: { name: "worker", kind: "agent" } },
    { ...wren, info: { name: "wren", kind: "agent" } },
  ]);
  owner = new Channel(made.access, relay, human);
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

async function now() {
  const { messages } = await owner.history(0);
  const last = messages.at(-1)!;
  return { last, state: fold(messages, rosterOf(await owner.members()), Date.now()) };
}

const event = (ev: object) => owner.send("", { kind: "event", ev: ev as never });

test("an answer to an event without a room and a message in a spec's room lands in the spec's room, in either order", async () => {
  const ask = await owner.send("a list, please");
  const v = await event({ op: "spec.set", ask, text: "# A list\n\n## Done when\n- [ ] it is there" });
  await event({ op: "spec.approve", ask, v });
  const comment = await owner.send("flat ones only", { re: [ask] });
  const task = await event({ op: "task.add", title: "a task" });
  const waits = await event({ op: "task.wait", task, reason: "an answer" });
  for (const re of [`${waits},${comment}`, `${comment},${waits}`]) {
    expect((await kiwi("send", "both", "--re", re)).said).toContain("sent #");
    const { last, state } = await now();
    expect([last.body, last.re, state.roomOf.get(last.seq)]).toEqual(["both", [comment, waits], `spec:${ask}`]);
  }
  const { seq } = (await now()).last;
  const alone = await kiwi("send", "alone", "--re", String(waits), "--room", `spec:${ask}`);
  expect(alone.said).toContain(`would land in #general, not in #spec-${ask}`);
  expect(alone.code).not.toBe(0);
  expect((await now()).last.seq).toBe(seq);
});

test("--to '#N' goes to the one in that direct thread, and --to '#general' names nobody", async () => {
  const direct = await owner.send("a word", { to: ["worker"], dm: true });
  expect((await kiwi("send", "yes?", "--to", `#${direct}`)).said).toContain("sent #");
  expect((await now()).last).toMatchObject({ body: "yes?", to: ["human"], dm: true, re: [direct] });
  const plain = await owner.send("for all");
  for (const more of [["--re", String(plain)], []]) {
    expect((await kiwi("send", "noted", "--to", "#general", ...more)).said).toContain("sent #");
    const { last } = await now();
    expect([last.body, last.to]).toEqual(["noted", undefined]);
  }
});

test("ask-human --close with a bad --re closes nothing", async () => {
  expect((await kiwi("ask-human", "glass or flat?")).code).toBe(0);
  const ask = (await now()).state.openAsks.at(-1)!.seq;
  for (const re of ["bad", "4,9"]) {
    const { code, said } = await kiwi("ask-human", "--close", String(ask), `--re=${re}`, "found it");
    expect(code).not.toBe(0);
    expect(said).toContain("--re takes ");
    expect((await now()).state.openAsks.map((a) => a.seq)).toContain(ask);
  }
  expect((await kiwi("ask-human", "--close", String(ask), "found it")).code).toBe(0);
  expect((await now()).state.openAsks.map((a) => a.seq)).not.toContain(ask);
});

const pick = ({ name, pk, xpk }: Identity) => ({ name, pk, xpk: xpk ?? "" });
const stored = () => readdirSync(dataDir, { recursive: true }).length;

async function refused(args: string[], words: string) {
  const [files, { last }] = [stored(), await now()];
  const { code, said } = await kiwi(...args);
  expect(said).toContain(words);
  expect(code).not.toBe(0);
  expect([(await now()).last.seq, stored()]).toEqual([last.seq, files]);
}

test("nobody outside a members-only room writes there, by send, --re, reply or ask-human, and no file goes up, also after being taken out", async () => {
  const note = join(home, "note.txt");
  writeFileSync(note, "a note");
  const room = await owner.makeRoom("quiet-corner", [pick(wren)]);
  const said = await owner.send("for the two of us", { room });
  const words = "only the members of #quiet-corner can write there, and you aren't one of them: nothing was sent";
  const ways = [
    ["send", "--to", "#quiet-corner", "me too"],
    ["send", "--re", String(said), "me too"],
    ["reply", String(said), "me too"],
  ];
  for (const way of ways) await refused(way[0] === "send" ? [...way, "--attach", note] : way, words);
  await refused(["ask-human", "--re", String(said), "may I?"], words);
  await owner.changeRoom(room, { members: [pick(wren), pick(worker)] });
  for (const way of ways) {
    expect((await kiwi(...way)).said).toContain("sent #");
    const { last, state } = await now();
    expect([last.body, state.roomOf.get(last.seq), state.rejected.get(last.seq)]).toEqual(["me too", room, undefined]);
  }
  await owner.changeRoom(room, { members: [pick(wren)] });
  for (const way of ways) await refused(way[0] === "send" ? [...way, "--attach", note] : way, words);
});

test("a file for a name nobody has stays here", async () => {
  const note = join(home, "note.txt");
  writeFileSync(note, "a note");
  await refused(["send", "--dm", "nobody", "--attach", note, "for you"], "a direct message goes to exactly one other member");
  await refused(["send", "--to", "@nobody", "--attach", note, "for you"], "a direct message goes to exactly one other member");
});

test("on hold an agent still answers a person, and what can't land says so before the hold does", async () => {
  const room = await owner.makeRoom("back-office", [pick(wren)]);
  const inside = await owner.send("for the two of us", { room });
  const direct = await owner.send("a word", { to: ["worker"], dm: true });
  const plain = await owner.send("for all");
  const others = await owner.send("for wren only", { to: ["wren"], dm: true });
  const event_ = await event({ op: "hold.set", on: true });
  const answers = [
    ["send", "--re", String(direct), "yes"],
    ["send", "--to", `#${direct}`, "yes"],
    ["send", "--to", "@human", "yes"],
    ["reply", String(direct), "yes"],
    ["reply", String(plain), "yes"],
  ];
  for (const way of answers) {
    expect((await kiwi(...way)).said).toContain("sent #");
    const { last, state } = await now();
    expect([last.body, last.to, state.rejected.get(last.seq)]).toEqual(["yes", ["human"], undefined]);
  }
  const hold = "the owner put the channel on hold";
  const outside = "only the members of #back-office can write there";
  const between = "in a direct thread between two others";
  for (const [way, words] of [
    [["send", "--to", "#general", "news"], hold],
    [["send", "--re", String(plain), "news"], hold],
    [["send", "--to", "@wren", "news"], hold],
    [["send", "--to", "#back-office", "news"], outside],
    [["send", "--re", String(inside), "news"], outside],
    [["reply", String(inside), "news"], outside],
    [["send", "--re", String(others), "news"], between],
    [["reply", String(others), "news"], between],
    [["send", "--re", String(event_ + 99), "news"], "can't be shown here"],
  ] as const)
    await refused([...way], words);
  await event({ op: "hold.set", on: false });
});
