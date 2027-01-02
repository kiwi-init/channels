import { spawnOwned } from "./owned.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity } from "@kiwi/core/identity.ts";
import { mintInvite } from "@kiwi/core/invite.ts";
import { startRelay } from "../src/relay/bun.ts";
import { memoryBudget } from "./check.ts";
import { kiwiCmd } from "./owner.ts";
import { markedChannels, readMarks } from "./home-state.ts";
import { newHandle } from "../src/cli/commands/join.ts";
import { identitiesIn, identitiesNear } from "../src/config/identities.ts";

setDefaultTimeout(90_000);

const made: string[] = [];
const scratch = (tag: string) => {
  const d = mkdtempSync(join(tmpdir(), `kiwi-join-invite-${tag}-`));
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

function run(home: string, args: string[], extra: Record<string, string> = {}, cwd = scratch("work")) {
  const p = spawnOwned(kiwiCmd(["join", ...args, "--model", "test-model"]), {
    cwd,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, KIWI_JOIN_POLL_MS: "100", KIWI_NO_HOOKS: "1", CLAUDECODE: "", CLAUDE_CONFIG_DIR: scratch("claude"), CLAUDE_PROJECT_DIR: "", ...extra },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()] as const).then(([exit, out, err]) => ({ exit, out, err }));
}

async function approveWhenReady(ownerCh: Channel, name: string) {
  const budget = memoryBudget();
  const end = Date.now() + 30_000;
  for (;;) {
    const req = (await ownerCh.requests({ budget })).find((r) => r.name === name);
    if (req?.check === "ready") return { req, member: await ownerCh.approve(req) };
    if (Date.now() > end) throw new Error(`${name}'s request never got ready`);
    await Bun.sleep(100);
  }
}

async function approveAfterExpiry(ownerCh: Channel, name: string, at: number) {
  const end = Date.now() + 30_000;
  for (;;) {
    const req = (await ownerCh.requests({ budget: memoryBudget() })).find((r) => r.name === name);
    if (req?.check === "ready") {
      await Bun.sleep(Math.max(0, at - Date.now()));
      return ownerCh.approve(req).then(
        () => "approved",
        (err: unknown) => String(err),
      );
    }
    if (Date.now() > end) throw new Error(`${name}'s request never got ready`);
    await Bun.sleep(100);
  }
}

const cursorOf = (home: string, name: string) => {
  const [alias] = markedChannels(home);
  return readMarks(home, alias!, name).cursor;
};

test("kiwi join --invite asks under the invite's handle and nickname, and the next session on that invite is refused", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const token = await mintInvite(owner, access.roomId, { handle: "brave-otter", nick: "Otter" });
  const home = scratch("home");
  const [joined, { req }] = await Promise.all([run(home, [code, "--invite", token, "--timeout", "60s"]), approveWhenReady(ownerCh, "brave-otter")]);
  expect([joined.exit, joined.err]).toEqual([0, expect.stringContaining("joined")]);
  expect(req).toMatchObject({ name: "brave-otter", display: "Otter", invite: { kind: "live" } });

  const second = await run(scratch("home"), [code, "--invite", token, "--timeout", "20s"]);
  expect([second.exit, second.err]).toEqual([1, expect.stringContaining("invite already used")]);
  expect((await ownerCh.members()).filter((m) => m.active && m.name === "brave-otter")).toHaveLength(1);

  await ownerCh.send("while you were away");
  const before = cursorOf(home, "brave-otter");
  const again = await run(home, [code, "--as", "brave-otter", "--timeout", "20s"]);
  expect([again.exit, again.out]).toEqual([0, expect.stringContaining("this key is already a member: resumed, nothing new was granted.")]);
  expect(cursorOf(home, "brave-otter")).toBe(before);
});

test("a token with one mistyped character is repaired before the request goes out", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const token = await mintInvite(owner, access.roomId, { handle: "typo-otter" });
  const at = 40;
  const typo = `${token.slice(0, at)}${token[at] === "A" ? "B" : "A"}${token.slice(at + 1)}`;
  const [joined] = await Promise.all([run(scratch("home"), [code, "--invite", typo, "--timeout", "60s"]), approveWhenReady(ownerCh, "typo-otter")]);
  expect([joined.exit, joined.err]).toEqual([0, expect.stringContaining("joining with the corrected token")]);
});

test("an invite naming a member whose key this computer holds doesn't make a fresh session that member; --as does (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("shared-home");
  const first = await mintInvite(owner, access.roomId, { handle: "calm-heron" });
  const [joined] = await Promise.all([run(home, [code, "--invite", first, "--timeout", "60s"], { CODEX_THREAD_ID: "first-thread" }), approveWhenReady(ownerCh, "calm-heron")]);
  expect(joined.exit).toBe(0);

  const again = await mintInvite(owner, access.roomId, { handle: "calm-heron" });
  const fresh = await run(home, [code, "--invite", again, "--timeout", "10s"], { CODEX_THREAD_ID: "fresh-thread" });
  expect(fresh.exit).toBe(2);
  expect(fresh.err).toContain("the invite names calm-heron, who is already a member with a key on this computer");
  expect(fresh.err).toContain(`kiwi join ${code} --as calm-heron`);
  expect(fresh.out).not.toContain("resumed");
  expect((await ownerCh.requests({ budget: memoryBudget() })).filter((r) => r.name === "calm-heron")).toHaveLength(0);

  const named = await run(home, [code, "--as", "calm-heron", "--timeout", "20s"], { CODEX_THREAD_ID: "fresh-thread" });
  expect([named.exit, named.out]).toEqual([0, expect.stringContaining("resumed")]);
});

test.skipIf(!process.env["KIWI_PARITY_BIN"])("an agent whose key file stayed when it left comes back with the printed invite command and a new key (#3947)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("left-home");
  const keyFile = (name: string) => join(home, "identities", access.roomId, `${name}.json`);
  const pkOf = (name: string) => (JSON.parse(readFileSync(keyFile(name), "utf8")) as { pk: string }).pk;
  const invited = async () => [code, "--invite", await mintInvite(owner, access.roomId, { handle: "calm-heron" }), "--timeout", "60s"];
  const [first] = await Promise.all([run(home, await invited()), approveWhenReady(ownerCh, "calm-heron")]);
  expect(first.exit).toBe(0);
  const old = pkOf("calm-heron");

  const path = join(home, "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8")) as { channels: Record<string, unknown> };
  writeFileSync(path, JSON.stringify({ ...cfg, aside: { mine: "torn" } }));
  const leaving = spawnOwned(kiwiCmd(["leave", "-c", Object.keys(cfg.channels)[0]!, "--as", "calm-heron"]), {
    cwd: scratch("work"),
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1", CLAUDECODE: "" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  expect([await leaving.exited, await new Response(leaving.stdout).text()]).toEqual([0, expect.stringContaining("its key stays in")]);
  expect(pkOf("calm-heron")).toBe(old);

  const [back] = await Promise.all([run(home, await invited()), approveWhenReady(ownerCh, "calm-heron")]);
  expect([back.exit, back.err]).toEqual([0, expect.stringContaining("joined")]);
  expect(back.out).not.toContain("resumed");
  expect(pkOf("calm-heron")).not.toBe(old);
  expect(pkOf("calm-heron-2")).toBe(old);

  const third = await run(home, await invited(), { CODEX_THREAD_ID: "fresh-thread" });
  expect([third.exit, third.err]).toEqual([2, expect.stringContaining("who is already a member with a key on this computer")]);
});

test.skipIf(!process.env["KIWI_PARITY_BIN"])("while the channel still lists who left, the owner is offered another name for it, and its own once the old one is removed (#3947)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("listed-home");
  const keyFile = join(home, "identities", access.roomId, "calm-heron.json");
  const pkOf = () => (JSON.parse(readFileSync(keyFile, "utf8")) as { pk: string }).pk;
  const invited = async () => [code, "--invite", await mintInvite(owner, access.roomId, { handle: "calm-heron" }), "--timeout", "60s"];
  const [first] = await Promise.all([run(home, await invited()), approveWhenReady(ownerCh, "calm-heron")]);
  expect(first.exit).toBe(0);
  const old = pkOf();
  const path = join(home, "config.json");
  const cfg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...cfg, left: { [access.roomId]: [old] } }));

  const joining = run(home, await invited());
  const end = Date.now() + 30_000;
  let asking: Awaited<ReturnType<Channel["requests"]>> = [];
  while (!asking.length && Date.now() < end) asking = await ownerCh.requests({ budget: memoryBudget() });
  expect(asking).toMatchObject([{ askedAs: "calm-heron" }]);
  expect(asking[0]!.name).not.toBe("calm-heron");
  await ownerCh.remove(old);
  await approveWhenReady(ownerCh, "calm-heron");
  const back = await joining;
  expect([back.exit, back.err]).toEqual([0, expect.stringContaining("joined")]);
  expect(pkOf()).not.toBe(old);
});

test.skipIf(!process.env["KIWI_PARITY_BIN"])("an invite for a name whose key file can't be read says so, and the file stays (#3947)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const home = scratch("torn-home");
  const keyFile = join(home, "identities", access.roomId, "calm-heron.json");
  mkdirSync(join(home, "identities", access.roomId), { recursive: true });
  writeFileSync(keyFile, "{");
  const token = await mintInvite(owner, access.roomId, { handle: "calm-heron" });
  const { exit, err } = await run(home, [code, "--invite", token, "--timeout", "10s"]);
  expect([exit, err]).toEqual([1, expect.stringContaining(`${keyFile} can't be read as a key`)]);
  expect(err).toContain("move it to another folder");
  expect(err).not.toContain("already a member");
  expect(readFileSync(keyFile, "utf8")).toBe("{");
});

test("an invite join that timed out before approval is finished by the same caller repeating it, on the same request (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("retry-home");
  const token = await mintInvite(owner, access.roomId, { handle: "slow-otter" });
  const env = { CODEX_THREAD_ID: "waiting-thread" };
  const work = scratch("retry-work");
  const first = await run(home, [code, "--invite", token, "--timeout", "3s"], env, work);
  expect(first.exit).toBe(3);
  expect(first.out).toContain("asked to join as slow-otter.");
  expect(first.out + first.err).toContain("run exactly the same command again");
  if (process.env["KIWI_PARITY_BIN"])
    expect(first.err).toContain("If an old slow-otter is still listed in the channel, the owner can let this one in: under another name, or as slow-otter after removing the old one.");

  const stranger = await run(home, [code, "--invite", token, "--timeout", "5s"], { CODEX_THREAD_ID: "other-thread" }, work);
  expect(stranger.exit).toBe(2);
  expect(stranger.err).toContain("the invite names slow-otter, who is already a member with a key on this computer");

  const [again] = await Promise.all([run(home, [code, "--invite", token, "--timeout", "60s"], env, work), approveWhenReady(ownerCh, "slow-otter")]);
  expect([again.exit, again.err]).toEqual([0, expect.stringContaining("joined")]);
  expect((await ownerCh.members()).filter((m) => m.active && m.name === "slow-otter")).toHaveLength(1);
});

test("two sessions starting a join on one invite at once from one computer: only one asks under its handle (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("race-home");
  const work = scratch("race-work");
  const token = await mintInvite(owner, access.roomId, { handle: "twin-otter" });
  const [a, b] = await Promise.all([
    run(home, [code, "--invite", token, "--timeout", "4s"], { CODEX_THREAD_ID: "thread-a" }, work),
    run(home, [code, "--invite", token, "--timeout", "4s"], { CODEX_THREAD_ID: "thread-b" }, work),
  ]);
  expect([a.exit, b.exit].sort()).toEqual([2, 3]);
  expect([a, b].filter((r) => r.out.includes("asked to join as twin-otter."))).toHaveLength(1);
  expect((await ownerCh.requests({ budget: memoryBudget() })).filter((r) => r.name === "twin-otter")).toHaveLength(1);
});

test("a first invite refused by the owner's side leaves no key behind, so a replacement invite for that handle joins (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("refused-home");
  const work = scratch("refused-work");
  const env = { CODEX_THREAD_ID: "refused-thread" };
  const stale = await mintInvite(owner, access.roomId, { handle: "late-otter", expiresAt: Date.now() + 1_500 });
  const [refused, approval] = await Promise.all([run(home, [code, "--invite", stale, "--timeout", "30s"], env, work), approveAfterExpiry(ownerCh, "late-otter", Date.now() + 1_600)]);
  expect(approval).not.toBe("approved");
  expect(refused.exit).toBe(1);
  expect(refused.err).toContain("the owner's side refused this request");
  const keys = join(home, "identities", access.roomId);
  expect(existsSync(keys) ? readdirSync(keys).filter((f) => f.startsWith("late-otter")) : []).toEqual([]);

  const fresh = await mintInvite(owner, access.roomId, { handle: "late-otter" });
  const [joined] = await Promise.all([run(home, [code, "--invite", fresh, "--timeout", "60s"], env, work), approveWhenReady(ownerCh, "late-otter")]);
  expect([joined.exit, joined.err]).toEqual([0, expect.stringContaining("joined")]);
});

test("a second session starting while the first is admitted on that invite never takes the new member's key (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("overlap-home");
  const work = scratch("overlap-work");
  const token = await mintInvite(owner, access.roomId, { handle: "quick-otter" });
  const [winner, , loser] = await Promise.all([
    run(home, [code, "--invite", token, "--timeout", "60s"], { CODEX_THREAD_ID: "winner-thread" }, work),
    approveWhenReady(ownerCh, "quick-otter"),
    Bun.sleep(300).then(() => run(home, [code, "--invite", token, "--timeout", "10s"], { CODEX_THREAD_ID: "loser-thread" }, work)),
  ]);
  expect([winner.exit, winner.err]).toEqual([0, expect.stringContaining("joined")]);
  expect(loser.exit).toBe(2);
  expect(loser.out).not.toContain("resumed");
  const member = (await ownerCh.members()).filter((m) => m.active && m.name === "quick-otter");
  expect(member).toHaveLength(1);
  const stored = JSON.parse(readFileSync(join(home, "identities", access.roomId, "quick-otter.json"), "utf8")) as { pk: string };
  expect(stored.pk).toBe(member[0]!.pk);
});

test("a key kept in the older shared layout counts as an existing member: an invite can't take it, and a refusal never deletes it (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("legacy-home");
  const work = scratch("legacy-work");
  const old = await generateIdentity("old-otter");
  mkdirSync(join(home, "identities"), { recursive: true });
  const legacy = join(home, "identities", "old-otter.json");
  writeFileSync(legacy, JSON.stringify(old, null, 2) + "\n", { mode: 0o600 });
  const env = { CODEX_THREAD_ID: "legacy-thread" };

  const named = await mintInvite(owner, access.roomId, { handle: "old-otter" });
  const fresh = await run(home, [code, "--invite", named, "--timeout", "10s"], env, work);
  expect(fresh.exit).toBe(2);
  expect(fresh.err).toContain("the invite names old-otter, who is already a member with a key on this computer");
  expect((JSON.parse(readFileSync(legacy, "utf8")) as { pk: string }).pk).toBe(old.pk);

  const stale = await mintInvite(owner, access.roomId, { handle: "old-otter", expiresAt: Date.now() + 1_500 });
  const [refused, approval] = await Promise.all([
    run(home, [code, "--as", "old-otter", "--invite", stale, "--timeout", "30s"], env, work),
    approveAfterExpiry(ownerCh, "old-otter", Date.now() + 1_600),
  ]);
  expect(approval).not.toBe("approved");
  expect(refused.exit).toBe(1);
  expect(refused.err).toContain("the owner's side refused this request");
  const kept = [join(home, "identities", access.roomId, "old-otter.json"), legacy].filter((f) => existsSync(f));
  expect(kept).toContain(legacy);
  for (const f of kept) expect((JSON.parse(readFileSync(f, "utf8")) as { pk: string }).pk).toBe(old.pk);
});

test("a member whose key sits in the older shared layout resumes with --as, without a new request (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("legacy-member-home");
  const work = scratch("legacy-member-work");
  const env = { CODEX_THREAD_ID: "legacy-member-thread" };
  const token = await mintInvite(owner, access.roomId, { handle: "aged-otter" });
  const [joined] = await Promise.all([run(home, [code, "--invite", token, "--timeout", "60s"], env, work), approveWhenReady(ownerCh, "aged-otter")]);
  expect(joined.exit).toBe(0);
  const roomKey = join(home, "identities", access.roomId, "aged-otter.json");
  const legacy = join(home, "identities", "aged-otter.json");
  const pk = (JSON.parse(readFileSync(roomKey, "utf8")) as { pk: string }).pk;
  writeFileSync(legacy, readFileSync(roomKey, "utf8"), { mode: 0o600 });
  rmSync(roomKey);

  const again = await run(home, [code, "--as", "aged-otter", "--timeout", "10s"], env, work);
  expect([again.exit, again.out]).toEqual([0, expect.stringContaining("resumed")]);
  expect((await ownerCh.requests({ budget: memoryBudget() })).filter((r) => r.name === "aged-otter")).toHaveLength(0);
  expect((JSON.parse(readFileSync(roomKey, "utf8")) as { pk: string }).pk).toBe(pk);
});

async function denyWhenReady(ownerCh: Channel, name: string) {
  const end = Date.now() + 30_000;
  for (;;) {
    const req = (await ownerCh.requests({ budget: memoryBudget() })).find((r) => r.name === name);
    if (req?.check === "ready") return ownerCh.deny(req.id);
    if (Date.now() > end) throw new Error(`${name}'s request never got ready`);
    await Bun.sleep(100);
  }
}

test("the owner denying a request made with a key from the older shared layout keeps that key (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("legacy-denied-home");
  const work = scratch("legacy-denied-work");
  const old = await generateIdentity("kept-otter");
  mkdirSync(join(home, "identities"), { recursive: true });
  const legacy = join(home, "identities", "kept-otter.json");
  writeFileSync(legacy, JSON.stringify(old, null, 2) + "\n", { mode: 0o600 });
  const [denied] = await Promise.all([run(home, [code, "--as", "kept-otter", "--timeout", "30s"], { CODEX_THREAD_ID: "legacy-denied-thread" }, work), denyWhenReady(ownerCh, "kept-otter")]);
  expect(denied.exit).toBe(1);
  expect(denied.err).toContain("the owner denied this request");
  const kept = [join(home, "identities", access.roomId, "kept-otter.json"), legacy].filter((f) => existsSync(f));
  expect(kept).toContain(legacy);
  for (const f of kept) expect((JSON.parse(readFileSync(f, "utf8")) as { pk: string }).pk).toBe(old.pk);
});

test("a bare join from a session with a proven seat resumes it while its key sits in the older shared layout (#20527)", async () => {
  const owner = await generateIdentity("boss");
  const { code, access } = await Channel.create(relay, owner, { name: "boss" });
  const ownerCh = new Channel(access, relay, owner);
  const home = scratch("legacy-seat-home");
  const work = scratch("legacy-seat-work");
  const env = { CODEX_THREAD_ID: "legacy-seat-thread" };
  const token = await mintInvite(owner, access.roomId, { handle: "seat-otter" });
  const [joined] = await Promise.all([run(home, [code, "--invite", token, "--timeout", "60s"], env, work), approveWhenReady(ownerCh, "seat-otter")]);
  expect(joined.exit).toBe(0);
  const roomKey = join(home, "identities", access.roomId, "seat-otter.json");
  const pk = (JSON.parse(readFileSync(roomKey, "utf8")) as { pk: string }).pk;
  writeFileSync(join(home, "identities", "seat-otter.json"), readFileSync(roomKey, "utf8"), { mode: 0o600 });
  rmSync(roomKey);

  const again = await run(home, [code, "--timeout", "10s"], env, work);
  expect([again.exit, again.out]).toEqual([0, expect.stringContaining("resumed")]);
  expect(again.out).toContain('You\'re "seat-otter"');
  expect((await ownerCh.requests({ budget: memoryBudget() })).filter((r) => r.name !== "boss")).toHaveLength(0);
  expect((JSON.parse(readFileSync(roomKey, "utf8")) as { pk: string }).pk).toBe(pk);
});

test("a new automatic handle never takes a name held by a key in the older shared layout (#20527)", async () => {
  const home = scratch("legacy-names");
  const room = "room-legacy-names";
  const counting = () => {
    let i = 0;
    return (n: number) => i++ % n;
  };
  const first = newHandle([], [], counting());
  mkdirSync(join(home, "identities", room), { recursive: true });
  writeFileSync(join(home, "identities", `${first}.json`), JSON.stringify(await generateIdentity(first), null, 2) + "\n", { mode: 0o600 });
  const before = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  try {
    expect(newHandle(identitiesIn(room), [], counting())).toBe(first);
    expect(identitiesNear(room)).toEqual([first]);
    const picked = newHandle(identitiesNear(room), [], counting());
    expect(picked).not.toBe(first);
    expect(picked).toBe(newHandle([first], [], counting()));
  } finally {
    if (before === undefined) delete process.env.KIWI_HOME;
    else process.env.KIWI_HOME = before;
  }
});

describe("an old key file that stayed behind after the owner picked another name (#3977)", () => {
  test.each(["--as", "no name", "an invite"])("the same command with --as OLD ends a join started with %s", async (kind) => {
    const owner = await generateIdentity("boss");
    const { code, access } = await Channel.create(relay, owner, { name: "boss" });
    const ownerCh = new Channel(access, relay, owner);
    const home = scratch("home");
    const work = scratch("work");
    const start = { "--as": ["--as", "ash"], "no name": [], "an invite": ["--invite", await mintInvite(owner, access.roomId, { handle: "ash" })] }[kind]!;
    const first = run(home, [code, ...start, "--timeout", "60s"], {}, work);
    const budget = memoryBudget();
    const end = Date.now() + 30_000;
    let req = (await ownerCh.requests({ budget }))[0];
    while (req?.check !== "ready") {
      if (Date.now() > end) throw new Error("the request never got ready");
      await Bun.sleep(100);
      req = (await ownerCh.requests({ budget }))[0];
    }
    await ownerCh.approve(req, { name: "fox" });
    expect((await first).exit).toBe(0);

    const dir = join(home, "identities", access.roomId);
    const key = JSON.parse(readFileSync(join(dir, "fox.json"), "utf8"));
    writeFileSync(join(dir, `${req.name}.json`), JSON.stringify({ ...key, name: req.name }), { mode: 0o600 });
    const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, channels: {}, bindings: {} }));

    const named = kind === "--as" ? start : [...start, "--as", req.name];
    const again = await run(home, [code, ...named, "--timeout", "20s"], {}, work);
    expect([again.exit, again.err]).toEqual([0, expect.stringContaining("as fox")]);
    expect(readdirSync(dir)).toEqual(["fox.json"]);
  });
});
