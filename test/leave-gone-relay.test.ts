import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(60_000);

const made: string[] = [];
const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-leave-${tag}-`));
  made.push(d);
  return d;
};
const start = (tag: string) => {
  const server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: scratch(tag) });
  return { server, url: server.url.origin };
};

const owner = scratch("owner");
const agent = scratch("agent");
let gone: ReturnType<typeof start>;
let kept: ReturnType<typeof start>;

const spawn = (relay: string, home: string, args: string[]) =>
  spawnOwned(kiwiCmd(args), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, CHANNELS_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

async function run(relay: string, home: string, ...args: string[]) {
  const p = spawn(relay, home, args);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function ok(relay: string, home: string, ...args: string[]): Promise<string> {
  const r = await run(relay, home, ...args);
  if (r.code !== 0) throw new Error(`kiwi ${args.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out;
}

async function admit(relay: string, channel: string, code: string, name: string): Promise<void> {
  const joining = spawn(relay, agent, ["join", code, channel, "--as", name]);
  const end = Date.now() + 20_000;
  let digits: string | undefined;
  while (!digits) {
    if (Date.now() > end) throw new Error(`${name}'s request never came`);
    digits = /(\d{3}-\d{3})/.exec(await ok(relay, owner, "-c", channel, "--as", "human", "requests"))?.[1];
  }
  await ok(relay, owner, "-c", channel, "--as", "human", "approve", digits, "--yes");
  expect(await joining.exited).toBe(0);
}

interface Here {
  channels: Record<string, { roomId: string }>;
}
const config = () => JSON.parse(readFileSync(join(agent, "config.json"), "utf8")) as Here;

function files(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const all = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(dir, f)).isFile());
  return Object.fromEntries(all.sort().map((f) => [f, readFileSync(join(dir, f), "base64")]));
}
const channelHere = (alias: string) => ({ config: config().channels[alias], keys: files(join(agent, "identities", config().channels[alias]?.roomId ?? "")) });

beforeAll(async () => {
  gone = start("gone");
  kept = start("kept");
  const codeOf = async (relay: string, name: string) => /join code: (\S+)/.exec(await ok(relay, owner, "create", name, "--as", "lead", "--open"))?.[1] ?? "";
  const first = await codeOf(gone.url, "away");
  const second = await codeOf(kept.url, "near");
  for (const name of ["ann", "bob", "cat"]) await admit(gone.url, "away", first, name);
  await admit(kept.url, "near", second, "dan");
  await ok(kept.url, agent, "-c", "near", "--as", "dan", "send", "hello");
});

afterAll(() => {
  gone?.server.stop(true);
  kept?.server.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

test("with its relay up, leave --here is an ordinary leave", async () => {
  expect(await ok(gone.url, agent, "-c", "away", "--as", "cat", "leave", "--here")).toContain('cat left "away"; its key is gone from this machine');
  expect(await ok(gone.url, owner, "-c", "away", "--as", "lead", "status", "--all")).toMatch(/left or removed: .*cat/);
});

test("with its relay gone, a channel is forgotten only when asked, one agent at a time, and nothing else is touched", async () => {
  const near = channelHere("near");
  const { roomId } = config().channels["away"]!;
  gone.server.stop(true);

  const before = channelHere("away");
  const plain = await run(gone.url, agent, "-c", "away", "--as", "ann", "leave");
  expect(plain.code).toBe(1);
  expect(plain.err).toContain(`couldn't reach the relay at ${gone.url} (`);
  expect(plain.err).toContain("so nothing was forgotten: it may only be down for a moment");
  expect(plain.err).toContain("`kiwi leave --here -c away --as ann` forgets the channel on this computer only; the relay may still list ann");
  expect(channelHere("away")).toEqual(before);

  const one = await ok(gone.url, agent, "-c", "away", "--as", "ann", "leave", "--here");
  expect(one).toContain('forgot ann in "away" on this computer: its key and what it had read are deleted here. The channel stays here for bob');
  expect(one).not.toContain("set aside");
  expect(one).toContain(`the relay at ${gone.url} couldn't be reached, so it may still list ann, with its tasks in its name. To come back, ann needs a new join code from the owner`);
  expect(Object.keys(channelHere("away").keys)).toEqual(["bob.json"]);

  mkdirSync(join(agent, "cache"), { recursive: true });
  writeFileSync(join(agent, "cache", `${roomId}.jsonl.aside`), `${JSON.stringify({ seq: 1, ev: { op: "room.msg" } })}\n`);
  const last = await ok(gone.url, agent, "-c", "away", "--as", "bob", "leave", "--here");
  expect(last).toContain(`forgot "away" on this computer: bob's key, the channel's messages and its downloads are deleted here`);
  expect(last).toContain("Some older private messages from this channel are still on this computer, set aside.");
  expect(Object.keys(config().channels)).toEqual(["near"]);
  expect(existsSync(join(agent, "identities", roomId))).toBe(false);
  expect(channelHere("near")).toEqual(near);
  expect(await ok(kept.url, agent, "-c", "near", "--as", "dan", "log")).toContain("hello");
});

test("the owner's key is never forgotten, and the refusal says why", async () => {
  const refused = await run(gone.url, owner, "-c", "away", "--as", "human", "leave", "--here");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("this key owns the channel, so it stays on this computer: a deleted owner's key can't be brought back");
});
