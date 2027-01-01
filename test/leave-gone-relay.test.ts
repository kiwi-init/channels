import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";

setDefaultTimeout(180_000);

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

async function tapped(port: number) {
  const held: { armed: boolean; release: (() => void)[]; caught: () => void } = { armed: false, release: [], caught: () => {} };
  const open = new Set<Socket>();
  const server = createServer((near) => {
    const far = connect(port, "127.0.0.1");
    for (const s of [near, far]) {
      open.add(s);
      s.on("error", () => s.destroy());
      s.on("close", () => {
        open.delete(s);
        near.destroy();
        far.destroy();
      });
    }
    near.on("data", (d) => {
      if (held.armed && /^GET \S+\/messages/.test(d.toString("latin1"))) {
        held.armed = false;
        far.pause();
        held.release.push(() => far.resume());
        held.caught();
      }
      far.write(d);
    });
    far.on("data", (d) => void near.write(d));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    holdNextRead: () =>
      new Promise<void>((done) => {
        held.caught = done;
        held.armed = true;
      }),
    release: () => held.release.splice(0).forEach((go) => go()),
    stop: () => {
      server.close();
      for (const s of open) s.destroy();
    },
  };
}

const owner = scratch("owner");
const agent = scratch("agent");
const single = scratch("single");
let gone: ReturnType<typeof start>;
let kept: ReturnType<typeof start>;
let tap: Awaited<ReturnType<typeof tapped>>;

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

async function admit(relay: string, channel: string, code: string, name: string, home = agent): Promise<void> {
  const joining = spawn(relay, home, ["join", code, channel, "--as", name]);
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
const config = (home = agent) => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Here;

function files(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const all = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(dir, f)).isFile());
  return Object.fromEntries(all.sort().map((f) => [f, readFileSync(join(dir, f), "base64")]));
}
const channelHere = (alias: string, home = agent) => ({ config: config(home).channels[alias], keys: files(join(home, "identities", config(home).channels[alias]?.roomId ?? "")) });
const HINT = "leave --here";
const WAITING = "Trying for 30 s whether it comes back; until then nothing is forgotten";

beforeAll(async () => {
  gone = start("gone");
  kept = start("kept");
  const codeOf = async (relay: string, name: string) => /join code: (\S+)/.exec(await ok(relay, owner, "create", name, "--as", "lead", "--open"))?.[1] ?? "";
  const first = await codeOf(gone.url, "away");
  const second = await codeOf(kept.url, "near");
  for (const name of ["ann", "bob", "cat", "ivy", "joy", "kim"]) await admit(gone.url, "away", first, name);
  await admit(gone.url, "away", first, "eve", single);
  for (const name of ["dan", "gil"]) await admit(kept.url, "near", second, name);
  tap = await tapped(kept.server.port!);
  await admit(tap.url, "near", second, "fay", single);
  await ok(kept.url, agent, "-c", "near", "--as", "dan", "send", "hello");
});

afterAll(() => {
  gone?.server.stop(true);
  tap?.stop();
  kept?.server.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

test("an agent whose key owns another channel leaves, and is told that the key stays", async () => {
  const path = join(agent, "config.json");
  const { roomId } = config().channels["near"]!;
  const key = JSON.parse(readFileSync(join(agent, "identities", roomId, "gil.json"), "utf8")) as { pk: string };
  const cfg = JSON.parse(readFileSync(path, "utf8")) as object;
  writeFileSync(path, JSON.stringify({ ...cfg, aside: { mine: { ...config().channels["near"], roomId: "another-room", ownerPk: key.pk } } }));
  expect(await ok(kept.url, agent, "-c", "near", "--as", "gil", "leave")).toContain('gil left "near"; its key stays on this computer, because another channel uses it');
  expect(existsSync(join(agent, "identities", roomId, "gil.json"))).toBe(false);
  expect(JSON.parse(readFileSync(join(agent, "identities", "another-room", "gil.json"), "utf8"))).toEqual(key);
});

test("with its relay up, leave --here is an ordinary leave", async () => {
  expect(await ok(gone.url, agent, "-c", "away", "--as", "cat", "leave", "--here")).toContain('cat left "away"; its key is gone from this machine');
  expect(await ok(gone.url, owner, "-c", "away", "--as", "lead", "status", "--all")).toMatch(/left or removed: .*cat/);
});

test("a key file that can't be read may be the owner's, so it and the channel stay, and the member still leaves", async () => {
  const dir = join(agent, "identities", config().channels["away"]!.roomId);
  const torn = join(dir, "torn.json");
  writeFileSync(torn, "{");
  const said = await ok(gone.url, agent, "-c", "away", "--as", "ivy", "leave");
  expect(said).toContain('ivy left "away"; its key is gone from this machine');
  expect(said).toContain(`"away" and its messages stay on this computer, because ${torn} can't be read and may be its owner's key`);
  expect([existsSync(torn), existsSync(join(dir, "ivy.json"))]).toEqual([true, false]);
  expect(Object.keys(config().channels)).toContain("away");
  rmSync(torn);
});

test("a leave the relay took says what stayed on this computer, and why", async () => {
  const path = join(agent, "config.json");
  const { roomId } = config().channels["away"]!;
  const before = readFileSync(path, "utf8");
  const keyFile = (name: string) => join(agent, "identities", roomId, `${name}.json`);
  const leave = async (name: string, mine: unknown) => {
    writeFileSync(path, JSON.stringify({ ...(JSON.parse(before) as object), aside: { mine } }));
    const r = await run(gone.url, agent, "-c", "away", "--as", name, "leave");
    expect(existsSync(keyFile(name))).toBe(true);
    expect(await ok(gone.url, owner, "-c", "away", "--as", "lead", "status", "--all")).toMatch(new RegExp(`left or removed: .*${name}`));
    return r;
  };

  const odd = await leave("joy", "torn");
  expect(odd.code).toBe(0);
  expect(odd.out).toContain(`joy left "away"; its key stays in ${keyFile("joy")}, because the entry "mine" in config.json can't be read and may need it`);

  const { pk } = JSON.parse(readFileSync(keyFile("kim"), "utf8")) as { pk: string };
  const blocked = join(agent, "identities", "blocked-room");
  writeFileSync(blocked, "a file where a folder belongs");
  const stuck = await leave("kim", { ...config().channels["away"], roomId: "blocked-room", ownerPk: pk });
  expect(stuck.code).toBe(1);
  expect(stuck.err).toContain("kim left \"away\" on the relay, but something stayed on this computer: couldn't copy kim's key for the channel it owns to");
  expect(stuck.err).not.toContain("nothing was");

  for (const f of [blocked, keyFile("joy"), keyFile("kim")]) rmSync(f);
  writeFileSync(path, before);
});

test("with its relay gone, a channel is forgotten only when asked, one agent at a time, and nothing else is touched", async () => {
  const near = channelHere("near");
  const singleNear = channelHere("near", single);
  const { roomId } = config().channels["away"]!;
  const port = gone.server.port!;
  gone.server.stop(true);

  const before = channelHere("away");
  const plain = await run(gone.url, agent, "-c", "away", "--as", "ann", "leave");
  expect(plain.code).toBe(1);
  expect(plain.err).toContain(`couldn't reach the relay at ${gone.url} (`);
  expect(plain.err).toContain("so nothing was forgotten: it may only be down for a moment");
  expect(plain.err).toContain("`kiwi leave --here -c away --as ann` forgets the channel on this computer only; the relay may still list ann");
  expect(channelHere("away")).toEqual(before);

  for (const answer of [() => new Response("<html>Welcome to this network</html>", { headers: { "content-type": "text/html" } }), () => new Response("{}", { status: 503 })]) {
    const other = Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 0, fetch: answer });
    for (const r of await Promise.all([[], ["--here"]].map((here) => run(gone.url, agent, "-c", "away", "--as", "ann", "leave", ...here)))) {
      expect(r.code).toBe(1);
      expect(r.err).not.toContain(HINT);
    }
    expect(channelHere("away")).toEqual(before);
    other.stop(true);
  }

  const waiting = spawn(gone.url, agent, ["-c", "away", "--as", "ann", "leave", "--here"]);
  let said = "";
  let back: ReturnType<typeof Bun.serve> | undefined;
  for await (const part of waiting.stderr) {
    said += new TextDecoder().decode(part);
    if (!back && said.includes(WAITING)) back = Bun.serve({ port, hostname: "127.0.0.1", fetch: () => new Response("", { status: 502 }) });
  }
  expect(await waiting.exited).toBe(1);
  back?.stop(true);
  expect(said).toContain(`the relay at ${gone.url} is there`);
  expect(channelHere("away")).toEqual(before);

  mkdirSync(join(single, "cache"), { recursive: true });
  writeFileSync(join(single, "cache", `${roomId}.jsonl.aside`), `${JSON.stringify({ seq: 1, ev: { op: "room.msg" } })}\n`);
  const [one, last] = await Promise.all([run(gone.url, agent, "-c", "away", "--as", "ann", "leave", "--here"), run(gone.url, single, "-c", "away", "--as", "eve", "leave", "--here")]);
  for (const r of [one, last]) {
    expect(r.code).toBe(0);
    expect(r.err).toContain(WAITING);
    expect(r.err).not.toContain("ignored");
  }
  expect(one.out).toContain('forgot ann in "away" on this computer: its key and what it had read are deleted here. The channel stays here for bob');
  expect(one.out).not.toContain("set aside");
  expect(one.out).toContain(`the relay at ${gone.url} couldn't be reached, so it may still list ann, with its tasks in its name. To come back`);
  if (process.env["KIWI_PARITY_BIN"])
    expect(one.out).toContain(
      "To come back as ann, ask the owner for a new join code. If the channel still lists an old ann, that alone isn't enough: the owner first removes the old one in the Channels app",
    );
  expect(Object.keys(channelHere("away").keys)).toEqual(["bob.json"]);
  expect(channelHere("near")).toEqual(near);
  expect(await ok(kept.url, agent, "-c", "near", "--as", "dan", "log")).toContain("hello");

  expect(last.out).toContain(`forgot "away" on this computer: eve's key, the channel's messages and its downloads are deleted here`);
  expect(last.out).toContain("Some older private messages from this channel are still on this computer, set aside.");
  expect(Object.keys(config(single).channels)).toEqual(["near"]);
  expect(existsSync(join(single, "identities", roomId))).toBe(false);
  expect(channelHere("near", single)).toEqual(singleNear);
});

test("one connection is enough to keep the channel, even when every later one fails", async () => {
  await Promise.all(
    [[], ["--here"]].map(async (here) => {
      const home = scratch("once");
      const { away } = config().channels;
      const keys = join("identities", away!.roomId);
      cpSync(join(agent, keys), join(home, keys), { recursive: true });
      const once = createServer((s) => {
        let asked = "";
        s.on("error", () => s.destroy());
        s.on("data", (d) => {
          asked += d.toString("latin1");
          if (process.env["KIWI_PARITY_BIN"]) return void s.end("not HTTP\r\n\r\n");
          if (asked.includes("/info")) once.close();
          s.end("HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:9/\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        });
        s.on("close", () => {
          if (!asked) once.close();
        });
      });
      const closed = new Promise<void>((done) => once.once("close", done));
      await new Promise<void>((done) => once.listen(0, "127.0.0.1", done));
      const relay = `http://127.0.0.1:${(once.address() as AddressInfo).port}`;
      writeFileSync(join(home, "config.json"), JSON.stringify({ channels: { away: { ...away, relay } } }));
      const r = await run(relay, home, "-c", "away", "--as", "bob", "leave", ...here);
      await closed;
      expect(r.code).toBe(1);
      expect(r.err).toContain(`the relay at ${relay} is there`);
      expect(r.err).not.toContain(HINT);
      expect(existsSync(join(home, keys, "bob.json"))).toBe(true);
    }),
  );
});

test("a read that ends after the last agent left brings nothing of the channel back, and leaving says the messages went", async () => {
  const { roomId } = config(single).channels["near"]!;
  await ok(kept.url, agent, "-c", "near", "--as", "dan", "send", "one more");
  const caught = tap.holdNextRead();
  const reading = spawn(tap.url, single, ["-c", "near", "--as", "fay", "log"]);
  await caught;
  const left = await ok(tap.url, single, "-c", "near", "--as", "fay", "leave");
  expect(left).toContain("No other agent here is in it, so its messages and downloads are deleted on this computer too.");
  tap.release();
  await reading.exited;
  expect(Object.keys(files(single)).filter((f) => f.includes(roomId))).toEqual([]);
  expect(config(single).channels).toEqual({});
});

test("the owner's key is never forgotten: the channel is set aside with it", async () => {
  const { roomId } = config(owner).channels["away"]!;
  const before = files(join(owner, "identities", roomId));
  expect(await ok(gone.url, owner, "-c", "away", "--as", "human", "leave", "--here")).toContain("kiwi channel restore away");
  expect(Object.keys(config(owner).channels)).toEqual(["near"]);
  expect(files(join(owner, "identities", roomId))).toEqual(before);
});
