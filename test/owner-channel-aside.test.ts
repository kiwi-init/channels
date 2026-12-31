import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/bun.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(120_000);

const made: string[] = [];
const scratch = (tag: string) => {
  const dir = mkdtempSync(join(tmpdir(), `kiwi-aside-${tag}-`));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const START = (dataDir: string, port = 0) => startRelay({ port, hostname: "127.0.0.1", dataDir });

const SHORT_WAIT = { KIWI_RELAY_TRIES_MS: "1000" };

const spawn = (relay: string, home: string, args: string[], wait: { KIWI_RELAY_TRIES_MS?: string } = SHORT_WAIT) =>
  spawnOwned(kiwiCmd(args), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, CHANNELS_HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1", ...wait },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

async function run(relay: string, home: string, ...args: string[]) {
  const p = spawn(relay, home, args);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}

async function runUntilItWaits(p: ReturnType<typeof spawn>, then: () => void | Promise<void>) {
  const out = new Response(p.stdout).text();
  let err = "";
  let waits = false;
  for await (const part of p.stderr) {
    err += new TextDecoder().decode(part);
    if (waits || !err.includes("until then nothing is changed")) continue;
    waits = true;
    await then();
  }
  return { code: await p.exited, out: await out, err };
}

interface Kept {
  channels: Record<string, { roomId: string }>;
  aside?: Record<string, { roomId: string }>;
}
const config = (home: string) => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Kept;
const keys = (home: string) => {
  const dir = join(home, "identities");
  const all = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => statSync(join(dir, f)).isFile());
  return Object.fromEntries(all.sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
};
const names = (home: string) => Object.keys(keys(home)).map((f) => f.split(/[\\/]/).at(-1));

async function owned() {
  const home = scratch("home");
  const server = START(scratch("relay"));
  const relay = server.url.origin;
  const created = await run(relay, home, "create", "away", "--as", "lead", "--open");
  if (created.code) throw new Error(created.err);
  return { home, server, relay, port: server.port! };
}

const asOwner = ["-c", "away", "--as", "human"];
const asLead = ["-c", "away", "--as", "lead"];

describe("a relay that no longer knows the channel", () => {
  test("never takes the owner's key: the owner is told how to set the channel aside, an agent's key goes alone", async () => {
    const { home, server, relay, port } = await owned();
    await server.stop(true);
    const empty = START(scratch("empty"), port);
    const before = keys(home);
    const said = await run(relay, home, ...asOwner, "status");
    expect(said.code).toBe(4);
    expect(said.err).toContain("nothing was deleted here");
    expect(said.err).toContain("`kiwi leave --here -c away --as human`");
    expect(keys(home)).toEqual(before);
    expect(Object.keys(config(home).channels)).toEqual(["away"]);

    const agent = await run(relay, home, ...asLead, "status");
    expect(agent.code).toBe(4);
    expect(agent.err).toContain('The owner\'s key of "away" stays');
    expect(names(home)).toEqual(["human.json"]);

    const aside = await run(relay, home, ...asOwner, "leave", "--here");
    expect(aside.code).toBe(0);
    expect(aside.out).toContain(`the relay at ${relay} answers, but it doesn't have this channel`);
    expect(names(home)).toEqual(["human.json"]);
    await empty.stop(true);
  });
});

describe("an owner's channel whose relay is gone", () => {
  let at: Awaited<ReturnType<typeof owned>>;
  beforeAll(async () => {
    at = await owned();
  });

  test("stays while the relay still has it, and a plain leave only names the command", async () => {
    const before = config(at.home);
    const plain = await run(at.relay, at.home, ...asOwner, "leave");
    expect(plain.code).toBe(1);
    expect(plain.err).toContain("close it from the Channels app");
    expect(plain.err).toContain("`kiwi leave --here -c away --as human` sets the channel aside on this computer and keeps the key");
    const here = await run(at.relay, at.home, ...asOwner, "leave", "--here");
    expect(here.code).toBe(1);
    expect(here.err).toContain('still has "away", so nothing was changed');
    expect(config(at.home)).toEqual(before);
  });

  test.skipIf(!!process.env["KIWI_PARITY_BIN"])("stays while an agent runs there, and names the command that stops it", async () => {
    const before = config(at.home);
    const runners = join(at.home, "agents", "runners.json");
    mkdirSync(join(at.home, "agents"), { recursive: true });
    writeFileSync(runners, JSON.stringify([{ alias: "away", as: "lead", dir: at.home, harness: "claude", at: Date.now() }]));
    const here = await run(at.relay, at.home, ...asOwner, "leave", "--here");
    rmSync(runners);
    expect([here.code, here.err]).toEqual([1, expect.stringContaining("`kiwi run --stop -c away --as lead`")]);
    expect(config(at.home)).toEqual(before);
  });

  test("stays when the relay says that the key is not a member", async () => {
    await at.server.stop(true);
    const before = { config: config(at.home), keys: keys(at.home) };
    const other = Bun.serve({ port: at.port, hostname: "127.0.0.1", fetch: () => Response.json({ error: "not a member of this channel" }, { status: 403 }) });
    const here = await run(at.relay, at.home, ...asOwner, "leave", "--here");
    await other.stop(true);
    expect([here.code, here.err]).toEqual([1, expect.stringContaining('still has "away"')]);
    expect({ config: config(at.home), keys: keys(at.home) }).toEqual(before);
  });

  test("an error that calls the channel closed or the key removed is still an error: no key goes, and the owner waits", async () => {
    const before = { config: config(at.home), keys: keys(at.home) };
    for (const tag of ["ChannelGone", "NotMember"]) {
      const other = Bun.serve({ port: at.port, hostname: "127.0.0.1", fetch: () => Response.json({ error: "bad gateway", tag }, { status: 502 }) });
      const said = await run(at.relay, at.home, ...asLead, "status");
      const aside = await run(at.relay, at.home, ...asOwner, "leave", "--here");
      await other.stop(true);
      expect(said.code).not.toBe(4);
      expect([aside.code, aside.err]).toEqual([0, expect.stringContaining("until then nothing is changed")]);
      expect(aside.out).toContain("answers with errors (");
      expect(keys(at.home)).toEqual(before.keys);
      expect((await run(at.relay, at.home, "channel", "restore", "away")).code).toBe(0);
      expect(config(at.home).channels).toEqual(before.config.channels);
    }
  });

  test("waits 30 s for the relay by itself, and stays when the relay is back before that", async () => {
    const before = { config: config(at.home), keys: keys(at.home) };
    let back: ReturnType<typeof Bun.serve> | undefined;
    const here = await runUntilItWaits(spawn(at.relay, at.home, [...asOwner, "leave", "--here"], {}), () => {
      back = Bun.serve({ port: at.port, hostname: "127.0.0.1", fetch: () => Response.json({ error: "not a member of this channel" }, { status: 403 }) });
    });
    await back?.stop(true);
    expect(here.err).toContain("Trying for 30 s whether it comes back; until then nothing is changed");
    expect([here.code, here.err]).toEqual([1, expect.stringContaining('still has "away"')]);
    expect({ config: config(at.home), keys: keys(at.home) }).toEqual(before);
  });

  test("is set aside after a whole wait of errors too, says so even when silence follows, and comes back", async () => {
    const before = { config: config(at.home), keys: keys(at.home) };
    const other = Bun.serve({ port: at.port, hostname: "127.0.0.1", fetch: () => Response.json({ error: "bad gateway", tag: "Internal" }, { status: 502 }) });
    const aside = await runUntilItWaits(spawn(at.relay, at.home, [...asOwner, "leave", "--here"]), () => other.stop(true));
    expect(aside.code).toBe(0);
    expect(aside.err).toContain("until then nothing is changed");
    expect(aside.out).toContain(`the relay at ${at.relay} answers with errors (`);
    expect(aside.out).toContain("kiwi channel restore away");
    expect(keys(at.home)).toEqual(before.keys);
    expect((await run(at.relay, at.home, "channel", "restore", "away")).code).toBe(0);
    expect(config(at.home).channels).toEqual(before.config.channels);
  });

  test("is set aside with every key and comes back as it was, also with the relay still away", async () => {
    const before = { config: config(at.home), keys: keys(at.home) };
    const aside = await run(at.relay, at.home, ...asOwner, "leave", "--here");
    expect(aside.err).toContain("until then nothing is changed");
    expect(aside.code).toBe(0);
    expect(aside.out).toContain(join(at.home, "identities"));
    expect(aside.out).toContain("kiwi channel restore away");
    expect(config(at.home).channels).toEqual({});
    expect(config(at.home).aside).toEqual(before.config.channels);
    expect(keys(at.home)).toEqual(before.keys);
    expect((await run(at.relay, at.home, "channels")).out).toContain("away  set aside, bring it back with: kiwi channel restore away");

    const back = await run(at.relay, at.home, "channel", "restore", "away");
    expect(back.code).toBe(0);
    expect(config(at.home).channels).toEqual(before.config.channels);
    expect(config(at.home).aside).toBeUndefined();
    expect(keys(at.home)).toEqual(before.keys);
  });

  test("gets a free name when its own is taken, and is refused when it is already here or can't be read", async () => {
    const { away } = config(at.home).channels;
    const write = (kept: unknown) => writeFileSync(join(at.home, "config.json"), JSON.stringify(kept));
    const other = { ...away, roomId: "another-room" };
    write({ channels: { away: other }, aside: { away } });
    const renamed = await run(at.relay, at.home, "channel", "restore", "away");
    expect(renamed.out).toContain('"away" is back on this computer as "away-2"');
    expect(config(at.home).channels).toEqual({ away: other, "away-2": away! });

    for (const [aside, why] of [
      [{ away }, 'already in that channel as "here"'],
      [{ away: { torn: true } }, "can't be read"],
      ["torn", "can't be read"],
      [{}, 'no channel "away" is set aside'],
    ] as const) {
      const kept = { channels: { here: away }, aside };
      write(kept);
      const refused = await run(at.relay, at.home, "channel", "restore", "away");
      expect([refused.code, refused.err]).toEqual([1, expect.stringContaining(why)]);
      expect(config(at.home) as unknown).toEqual(kept);
    }
  });
});
