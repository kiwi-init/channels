import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { makePin } from "@kiwi/core/pin.ts";
import { mintInvite } from "@kiwi/core/invite.ts";
import { memoryBudget } from "./check.ts";
import { PRESETS } from "@kiwi/core/presets.ts";
import { startRelay } from "../src/relay/bun.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(60_000);

const made: string[] = [];
const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-join-refused-${tag}-`));
  made.push(d);
  return d;
};

let server: ReturnType<typeof startRelay>;
let relay: string;

beforeAll(() => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir: scratch("relay") });
  relay = server.url.origin;
});

afterAll(() => {
  server.stop(true);
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

async function channelWithInvite() {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const roomId = decodeJoinCode(code).roomId;
  const token = await makePin(
    owner,
    roomId,
    PRESETS.find((p) => p.id === "builder")!,
  );
  return { owner, code, roomId, token, ch: new Channel(access, relay, owner) };
}

const otherOwnersToken = async (roomId: string) =>
  makePin(
    await generateIdentity("stranger"),
    roomId,
    PRESETS.find((p) => p.id === "builder")!,
  );

function join_(home: string, code: string, args: string[], extra: Record<string, string> = {}, cwd = scratch("work")) {
  const p = spawnOwned(kiwiCmd(["join", code, ...(args.includes("--as") || args.includes("--no-as") ? [] : ["--as", "dev"]), ...args.filter((a) => a !== "--no-as")]), {
    cwd,
    env: { ...process.env, HOME: home, KIWI_HOME: join(home, ".kiwi"), KIWI_RELAY: relay, KIWI_MODEL: "", CLAUDECODE: "", CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_PROJECT_DIR: "", ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()] as const).then(([exit, out, err]) => ({ exit, out, err }));
}

const keysIn = (home: string, roomId: string) => {
  const dir = join(home, ".kiwi", "identities", roomId);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

test("a join refused by the token check leaves no key for a fresh handle", async () => {
  const { code, roomId } = await channelWithInvite();
  const home = scratch("home");
  const { exit, err } = await join_(home, code, ["--model", "test-model", "--persona", await otherOwnersToken(roomId)]);
  expect([exit, err]).toEqual([2, expect.stringContaining("Could not verify this invite")]);
  expect(keysIn(home, roomId)).toEqual([]);
});

test("a join refused by an unreadable token leaves no key for a fresh handle", async () => {
  const { code, roomId, token } = await channelWithInvite();
  const home = scratch("home");
  const { err } = await join_(home, code, ["--model", "test-model", "--persona", `${token.slice(0, 50)}+${token.slice(51)}`]);
  expect(err).toContain("This invite token couldn't be read");
  expect(keysIn(home, roomId)).toEqual([]);
});

test("a join refused by the model check leaves no key for a fresh handle", async () => {
  const { code, roomId, token } = await channelWithInvite();
  const home = scratch("home");
  const { exit, err } = await join_(home, code, ["--persona", token]);
  expect(exit).not.toBe(0);
  expect(err).toContain("say what model runs you");
  expect(keysIn(home, roomId)).toEqual([]);
});

test("a refused join keeps an identity that was already on disk, unchanged", async () => {
  const { code, roomId, token } = await channelWithInvite();
  const home = scratch("home");
  const asked = await join_(home, code, ["--model", "test-model", "--persona", token, "--timeout", "3s"]);
  expect(asked.out).toContain("asked to join as dev");
  expect(keysIn(home, roomId)).toEqual(["dev.json"]);
  const key = readFileSync(join(home, ".kiwi", "identities", roomId, "dev.json"), "utf8");

  const byToken = await join_(home, code, ["--model", "test-model", "--persona", await otherOwnersToken(roomId)]);
  expect(byToken.err).toContain("Could not verify this invite");
  const byModel = await join_(home, code, ["--persona", token]);
  expect(byModel.err).toContain("say what model runs you");

  expect(keysIn(home, roomId)).toEqual(["dev.json"]);
  expect(readFileSync(join(home, ".kiwi", "identities", roomId, "dev.json"), "utf8")).toBe(key);
});

function denying(times: number, asked: string[] = []) {
  let left = times;
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (/\/(keys|requests)$/.test(url.pathname)) asked.push(`${req.method} ${url.pathname}`);
      if (req.method === "GET" && url.pathname.endsWith("/keys")) return Response.json({ error: "forbidden" }, { status: 403 });
      if (req.method === "POST" && url.pathname.endsWith("/requests") && left-- > 0) return Response.json({ error: "the owner denied this key", tag: "Denied" }, { status: 403 });
      return fetch(relay + url.pathname + url.search, { method: req.method, headers: req.headers, body: req.body });
    },
  });
}

const sharedIn = (home: string, key: object) => {
  const path = join(home, ".kiwi", "identities", `${"name" in key ? key.name : ""}.json`);
  mkdirSync(join(home, ".kiwi", "identities"), { recursive: true });
  writeFileSync(path, JSON.stringify(key));
  return path;
};

const pkOf = (text: string): string => (JSON.parse(text) as { pk: string }).pk;

async function requestOf(ch: Channel, name: string, pk?: string) {
  const end = Date.now() + 30_000;
  for (;;) {
    const req = (await ch.requests({ budget: memoryBudget() })).find((r) => r.name === name && (!pk || r.pk === pk));
    if (req?.check === "ready") return req;
    if (Date.now() > end) throw new Error(`${name}'s request never got ready`);
    await Bun.sleep(100);
  }
}

const saved = (home: string, roomId: string, files: Record<string, object | string>) => {
  const dir = join(home, ".kiwi", "identities", roomId);
  mkdirSync(dir, { recursive: true });
  for (const [name, key] of Object.entries(files)) writeFileSync(join(dir, `${name}.json`), typeof key === "string" ? key : JSON.stringify(key));
  return () => Object.fromEntries(keysIn(home, roomId).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
};

test("a denied key is replaced by a new one, but never the owner's", async () => {
  const { owner, code, roomId } = await channelWithInvite();
  const dev = await generateIdentity("dev");
  const home = scratch("home");
  const files = saved(home, roomId, { boss: owner, dev });
  const before = files();
  const at = denying(2);
  const via = { KIWI_RELAY: at.url.origin };

  const asOwner = await join_(home, code, ["--as", "boss", "--model", "test-model", "--timeout", "3s"], via);
  expect([asOwner.exit, asOwner.err]).toEqual([1, expect.stringContaining("boss's key owns this channel, so it stays")]);
  expect(files()).toEqual(before);

  const asDev = await join_(home, code, ["--model", "test-model", "--timeout", "3s"], via);
  expect(asDev.out).toContain("asked to join as dev");
  expect(files()["boss.json"]).toBe(before["boss.json"]!);
  expect(JSON.parse(files()["dev.json"]!).pk).not.toBe(dev.pk);
  await at.stop(true);
});

test("a key file that holds another name, or can't be read, is neither used nor replaced", async () => {
  const { owner, code, roomId } = await channelWithInvite();
  const at = denying(9);
  const cases: Record<string, object | string>[] = [{ dev: owner, boss: await generateIdentity("dev") }, { dev: "{" }];
  for (const files of cases) {
    const home = scratch("home");
    const now = saved(home, roomId, files);
    const before = now();
    const { exit, out } = await join_(home, code, ["--model", "test-model", "--timeout", "3s"], { KIWI_RELAY: at.url.origin });
    expect(exit).toBe(1);
    expect(out).not.toContain("asked to join");
    expect(now()).toEqual(before);
  }
  await at.stop(true);
});

const ownsAnother = (home: string, pk: string) => writeFileSync(join(home, ".kiwi", "config.json"), JSON.stringify({ channels: {}, aside: { mine: { roomId: "another-room", relay, ownerPk: pk } } }));

test("a denied key that owns another channel, and is nowhere else, is copied there before a new one takes its place", async () => {
  const theirs = await generateIdentity("dev");
  const { code, roomId } = await channelWithInvite();
  const home = scratch("home");
  const files = saved(home, roomId, { dev: theirs });
  ownsAnother(home, theirs.pk);
  const at = denying(1);
  const { out } = await join_(home, code, ["--model", "test-model", "--timeout", "3s"], { KIWI_RELAY: at.url.origin });
  await at.stop(true);
  expect(out).toContain("asked to join as dev");
  expect(pkOf(files()["dev.json"]!)).not.toBe(theirs.pk);
  expect(JSON.parse(readFileSync(join(home, ".kiwi", "identities", "another-room", "dev.json"), "utf8"))).toEqual(theirs);
});

test("a denied key from the older shared place stays there for the channel it owns", async () => {
  const theirs = await generateIdentity("dev");
  const { code, roomId } = await channelWithInvite();
  const home = scratch("home");
  const path = sharedIn(home, theirs);
  ownsAnother(home, theirs.pk);
  const at = denying(1);
  const { out } = await join_(home, code, ["--model", "test-model", "--timeout", "3s"], { KIWI_RELAY: at.url.origin });
  await at.stop(true);
  expect(out).toContain("asked to join as dev");
  expect(pkOf(readFileSync(path, "utf8"))).toBe(theirs.pk);
  expect(pkOf(readFileSync(join(home, ".kiwi", "identities", roomId, "dev.json"), "utf8"))).not.toBe(theirs.pk);
});

test("an approval under a name whose file holds another key stops, and every key stays", async () => {
  const { owner, code, roomId, ch } = await channelWithInvite();
  const home = scratch("home");
  const files = saved(home, roomId, { ash: owner, boss: await generateIdentity("ash") });
  const before = files();
  const joining = join_(home, code, ["--as", "finch", "--model", "test-model", "--timeout", "40s"]);
  await ch.approve(await requestOf(ch, "finch"), { name: "ash" });
  const { exit, err } = await joining;
  expect([exit, err]).toEqual([1, expect.stringContaining("doesn't hold ash's key")]);
  expect(files()).toEqual({ ...before, "finch.json": expect.any(String) });
});

test("a denied invite deletes only the key its own request made", async () => {
  const { owner, code, roomId, ch } = await channelWithInvite();
  const same = scratch("work");
  const invite = (handle: string) => mintInvite(owner, roomId, { handle });
  const session = { CODEX_THREAD_ID: "one-thread" };
  const home = scratch("home");
  const args = ["--no-as", "--invite", await invite("made-otter"), "--model", "test-model"];
  expect((await join_(home, code, [...args, "--timeout", "4s"], session, same)).out).toContain("asked to join as made-otter");
  const path = join(home, ".kiwi", "identities", roomId, "made-otter.json");
  const made = pkOf(readFileSync(path, "utf8"));
  const again = join_(home, code, [...args, "--timeout", "40s"], session, same);
  await ch.deny((await requestOf(ch, "made-otter", made)).id);
  expect((await again).err).toContain("the owner denied this request");
  expect(existsSync(path)).toBe(false);
});

test("a retry whose key file holds another key by now neither asks with it nor replaces it", async () => {
  const { owner, code, roomId } = await channelWithInvite();
  const invite = await mintInvite(owner, roomId, { handle: "swap-otter" });
  for (const [by, older] of [
    [["--invite", invite], false],
    [[], false],
    [[], true],
  ] as const) {
    const home = scratch("home");
    const same = scratch("work");
    const session = { CODEX_THREAD_ID: "one-thread" };
    const args = ["--no-as", ...by, "--model", "test-model", "--timeout", "4s"];
    const { out } = await join_(home, code, args, session, same);
    const name = /asked to join as ([\w-]+)/.exec(out)![1]!;
    const path = join(home, ".kiwi", "identities", roomId, `${name}.json`);
    const other = JSON.stringify(await generateIdentity(name));
    writeFileSync(path, other);
    if (older) {
      const at = join(home, ".kiwi", "config.json");
      writeFileSync(at, readFileSync(at, "utf8").replace(/,\s*"pk": "[^"]*"/, ""));
      expect(readFileSync(at, "utf8")).toContain(`"as": "${name}"`);
    }
    const asked: string[] = [];
    const at = denying(1, asked);
    const again = await join_(home, code, args, { ...session, KIWI_RELAY: at.url.origin }, same);
    await at.stop(true);
    if (by.length) {
      expect([again.exit, again.err]).toEqual([2, expect.stringContaining("the invite names swap-otter, who is already a member")]);
      expect(asked).toEqual([]);
    } else {
      expect(again.out).toContain("asked to join as ");
      expect(again.out).not.toContain(`asked to join as ${name}.`);
    }
    expect(readFileSync(path, "utf8")).toBe(other);
  }
});
