import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signRequest } from "@kiwi/core/auth.ts";
import { Channel } from "@kiwi/core/client.ts";
import { seal } from "@kiwi/core/crypto.ts";
import { generateIdentity, sign, type Identity } from "@kiwi/core/identity.ts";
import { PROTOCOL_VERSION } from "@kiwi/core/protocol.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonSock, stopDaemon } from "../src/daemon.ts";
import { startRelay } from "../src/relay/bun.ts";
import { OPEN_POLICY } from "../src/relay/policy.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd } from "./owner.ts";

setDefaultTimeout(240_000);

const POSTERS = 55;
const EACH = 110;
const IN_THREAD = 10;
const home = mkdtempSync(join(tmpdir(), "kiwi-old-task-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-old-task-relay-"));
const was = process.env.KIWI_HOME;
process.env.KIWI_HOME = home;

let server: ReturnType<typeof startRelay> | undefined;
let relay = "";
let task = 0;
let fresh = 0;
let left = 0;
let edited = 0;
let reworded = 0;

async function filler(room: string, key: string, posters: readonly Identity[], thread: number) {
  const [by] = posters;
  if (!by) throw new Error("nobody posts");
  const sealed = async (who: Identity, body: string, task?: number) => {
    const said = await sign(who, { v: PROTOCOL_VERSION, id: crypto.randomUUID(), from: who.name, kind: "msg", body, ts: Date.now(), ...(task !== undefined ? { task } : {}) });
    return JSON.stringify({ ...(await seal(key, room, said)), e: 0 });
  };
  const idle = await sealed(by, "filler");
  await Promise.all(
    posters.map(async (poster) => {
      for (let i = 0; i < EACH; i++) {
        const body = i < IN_THREAD ? await sealed(poster, `${poster.name} worked on it, ${i}`, thread) : idle;
        const authorization = `Bearer ${await signRequest(poster, room, "POST", "/messages", body)}`;
        const res = await fetch(new URL(`/v1/rooms/${room}/messages`, relay), { method: "POST", body, headers: { "content-type": "application/json", authorization } });
        if (!res.ok) throw new Error(`the relay said ${res.status}: ${await res.text()}`);
      }
    }),
  );
}

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir, policy: OPEN_POLICY });
  relay = server.url.origin;
  const owner = await generateIdentity("human");
  const reader = await generateIdentity("claude");
  const posters = await Promise.all(Array.from({ length: POSTERS }, (_, i) => generateIdentity(`s${i}`)));
  const made = await Channel.create(relay, owner, { name: "human" }, [{ ...reader, info: { name: "claude" } }, ...posters.map((p) => ({ ...p, info: { name: p.name } }))]);
  const ownerCh = new Channel(made.access, relay, owner);
  const asked = await ownerCh.send("paint the shed green");
  task = await ownerCh.send("", { re: [asked], ev: { op: "task.add", title: "Paint the shed", owner: "claude" } });
  const correction = await ownerCh.send("no, paint it blue", { task });
  await ownerCh.send("and only the door", { re: [correction] });
  await ownerCh.send("unrelated words");
  edited = await ownerCh.send("sand the gaet");
  await ownerCh.send("", { ev: { op: "msg.edit", seq: edited, body: "sand the gate" } });
  reworded = await ownerCh.send("", { re: [edited], ev: { op: "task.add", title: "The gate", owner: "claude" } });
  const [leaver] = posters;
  if (!leaver) throw new Error("nobody leaves");
  left = await new Channel(await Channel.resume(relay, made.code, leaver), relay, leaver).send("the old paint is lead", { task });
  await filler(made.access.roomId, made.access.keys["0"] ?? "", posters, task);
  await ownerCh.remove(leaver.pk);
  saveConfig({ channels: { test: { ...(await Channel.resume(relay, made.code, reader)), relay, code: made.code, as: "claude" } } });
  saveIdentity(reader, made.access.roomId);
  await kiwi(["status"]);
  await kiwi(["status"]);
  await ownerCh.send("the handle too", { re: [correction] });
  fresh = await ownerCh.send("", { ev: { op: "task.add", title: "A new one", owner: "claude" } });
});

afterAll(async () => {
  await stopDaemon(daemonSock(home)).catch(() => {});
  server?.stop(true);
  if (was === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = was;
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function kiwi(args: string[]): Promise<string> {
  const p = spawnOwned(kiwiCmd(["-c", "test", "--as", "claude", ...args]), {
    cwd: home,
    env: { ...process.env, KIWI_HOME: home, KIWI_RELAY: relay, CLAUDECODE: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if ((await p.exited) !== 0) throw new Error(`kiwi ${args.join(" ")} failed: ${err}`);
  return out;
}

test("a task older than what is kept of its thread says later words may be missing, and the command it names shows them", async () => {
  const shown = await kiwi(["task", "show", `T${task}`]);
  expect(shown).toContain("  │ paint the shed green");
  expect(shown).not.toContain("paint it blue");
  const note = /this task is old, so later words may be missing here: kiwi (log --task T\d+ -n \d+) shows them/.exec(shown);
  expect(note).not.toBeNull();
  const log = await kiwi(note?.[1]?.split(" ") ?? []);
  for (const said of ["no, paint it blue", "and only the door", "the handle too", "the old paint is lead", "s0 worked on it, 0", `s${POSTERS - 1} worked on it, ${IN_THREAD - 1}`])
    expect(log).toContain(said);
  for (const other of ["unrelated words", "filler"]) expect(log).not.toContain(other);
  expect(await kiwi(["show", String(left)])).toContain("the old paint is lead");
  expect(await kiwi(["task", "start", `T${task}`])).toContain("later words may be missing here");
  expect(await kiwi(["task", "show", `T${fresh}`])).not.toContain("may be missing");
});

test("a message edited long ago is printed with its new words", async () => {
  expect(await kiwi(["show", String(edited)])).toContain(": sand the gate (edited)");
  const shown = await kiwi(["task", "show", `T${reworded}`]);
  expect(shown).toContain(", edited:");
  expect(shown).toContain("  │ sand the gate");
  const log = await kiwi(["log", "-n", "6100"]);
  expect(log).toContain(": sand the gate (edited)");
  expect(log).not.toContain("sand the gaet");
});
