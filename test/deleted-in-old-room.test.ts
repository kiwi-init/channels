import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { cachePath } from "../src/config/cache.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { cachedLog } from "./home-state.ts";
import { OldRoom } from "./old-rooms.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(240_000);

const SENDERS = 8;
const PER_SENDER = 110;
const LETTER = "the spare key is under the blue pot";
const EDITED = "the spare key is under the red pot";
const KEPT = "the party starts at nine";
const FIRST = "bring a cake";
const BETTER = "bring two cakes";
const PUBLIC = "said to all by mistake";
const PRIVATE = [LETTER, EDITED, KEPT, FIRST, BETTER];

let home: string;
let dataDir: string;
let prevHome: string | undefined;
let server: ReturnType<typeof startRelay>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "kiwi-old-room-home-"));
  dataDir = mkdtempSync(join(tmpdir(), "kiwi-old-room-relay-"));
  prevHome = process.env.KIWI_HOME;
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
});

afterEach(async () => {
  await stopDaemon(daemonSock(home)).catch(() => {});
  server.stop(true);
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  for (const dir of [home, dataDir]) rmSync(dir, { recursive: true, force: true });
});

const pick = (id: Identity) => {
  if (!id.xpk) throw new Error(`${id.name} has no exchange key`);
  return { name: id.name, pk: id.pk, xpk: id.xpk };
};

const seen = (reads: Record<string, string>, text: string) => Object.keys(reads).filter((args) => reads[args]?.includes(text));

function onDisk(): string {
  return readdirSync(home, { recursive: true, encoding: "utf8" })
    .map((name) => join(home, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
    .map((path) => readFileSync(path, "latin1"))
    .join("\n");
}

for (const { where, early } of [
  { where: "at the start of a long channel, which is then never trimmed", early: true },
  { where: "above the part of a long channel that was already trimmed", early: false },
])
  test(`a deleted message in an older private room ${where} shows no text to anyone, and the room none to an outsider`, async () => {
    const relay = server.url.origin;
    const owner = await generateIdentity("human");
    const wren = await generateIdentity("wren");
    const finch = await generateIdentity("finch");
    const senders = await Promise.all(Array.from({ length: SENDERS }, (_, i) => generateIdentity(`s${i}`)));
    const joined = [wren, finch, ...senders].map((id) => ({ ...id, info: { name: id.name } }));
    const made = await Channel.create(relay, owner, { name: "human" }, joined);
    const { roomId } = made.access;
    const ch = new Channel(made.access, relay, owner);
    const seat = async (id: Identity) => ({ ...(await Channel.resume(relay, made.code, id)), relay, code: made.code, as: id.name });
    saveConfig({ channels: { wren: await seat(wren), finch: await seat(finch) } });
    for (const id of [wren, finch]) saveIdentity(id, roomId);

    const chatter = () =>
      Promise.all(
        senders.map(async (id) => {
          const from = new Channel(await Channel.resume(relay, made.code, id), relay, id);
          for (let i = 0; i < PER_SENDER; i++) await from.send(`${id.name} says ${i}`);
        }),
      );
    if (!early) await chatter();
    const room = new OldRoom(ch, roomId);
    await room.seal("party planning", [pick(owner), pick(wren)]);
    const goneSealed = await room.letter(owner, LETTER);
    const goneOpenly = await room.letter(owner, LETTER);
    await room.letter(owner, KEPT);
    const changed = await room.letter(owner, FIRST);
    const gonePublic = await ch.send(PUBLIC);
    if (early) await chatter();

    const kiwi = async (who: string, args: string[]) => {
      const p = spawnOwned(kiwiCmd(["-c", who, "--as", who, ...args]), {
        cwd: home,
        env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDECODE: "" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      await p.exited;
      return out + err;
    };
    const gone = [goneSealed, goneOpenly, gonePublic];
    const reads = async (who: string, more: string[][] = []) => {
      const all = [
        ["log", "--all", "-n", "2000"],
        ["log", "--all", "-n", "2000", "--json"],
        ["query", "select body from messages"],
        ["status"],
        ...gone.flatMap((seq) => [[], ["--json"], ["--raw"]].map((flags) => ["show", String(seq), ...flags])),
        ...more,
      ];
      const said: Record<string, string> = {};
      for (const args of all) said[args.join(" ")] = await kiwi(who, args);
      return said;
    };

    const wrenBefore = await reads("wren");
    const finchBefore = await reads("finch");
    expect(cachedLog(home, roomId, cachePath(roomId)).base).toBe(!early);
    for (const text of [LETTER, KEPT, FIRST]) expect(seen(wrenBefore, text)).not.toEqual([]);
    for (const text of PRIVATE) expect(seen(finchBefore, text)).toEqual([]);

    await room.change(owner, { op: "msg.edit", seq: goneSealed, body: EDITED });
    await room.change(owner, { op: "msg.edit", seq: changed, body: BETTER });
    await room.change(owner, { op: "msg.delete", seq: goneSealed });
    for (const seq of [goneOpenly, gonePublic]) await ch.send(`deleted #${seq}`, { kind: "event", ev: { op: "msg.delete", seq } });

    const wrenAfter = await reads("wren", [["listen", "--now", "--all"]]);
    const finchAfter = await reads("finch", [["listen", "--now", "--all"]]);
    for (const after of [wrenAfter, finchAfter]) for (const text of [LETTER, EDITED, PUBLIC]) expect(seen(after, text)).toEqual([]);
    for (const seq of gone) expect(wrenAfter[`show ${seq}`]).toContain("[deleted]");
    for (const text of [KEPT, BETTER]) expect(seen(wrenAfter, text)).not.toEqual([]);
    for (const text of PRIVATE) expect(seen(finchAfter, text)).toEqual([]);
    for (const seq of [goneSealed, goneOpenly]) expect(finchAfter[`show ${seq}`]).toContain(`#${seq} can't be shown here`);
    expect(finchAfter[`show ${gonePublic}`]).toContain("[deleted]");
    expect(cachedLog(home, roomId, cachePath(roomId)).base).toBe(!early);
    const disk = onDisk();
    for (const text of PRIVATE) expect(disk.includes(text)).toBe(false);
  });
