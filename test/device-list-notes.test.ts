import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { certUntil, nextLink, readDeviceList, rootLink, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { LIST_NOTE_WORDS } from "@kiwi/core/list-notes.ts";
import { doctorChecks } from "../src/cli/doctor.ts";
import { saveConfig, saveIdentity } from "../src/config.ts";
import { daemonHello, listenDaemon, startDaemon, type Daemon } from "../src/daemon.ts";
import { loadMachine, newMachine, saveMachine, type MachineFile } from "../src/machine.ts";
import { startRelay } from "../src/relay/bun.ts";
import { spawnOwned } from "./owned.ts";

setDefaultTimeout(30_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-list-notes-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-list-notes-relay-"));
const prev = { KIWI_HOME: process.env.KIWI_HOME, KIWI_RELAY: process.env.KIWI_RELAY };
let server: ReturnType<typeof startRelay>;
let ownerCh: Channel;
let daemon: Daemon;
let machine: MachineFile;
let person: Identity;
let desk: Identity;
let lost: Identity;
let before: DeviceLink[];
let kept: DeviceLink[];

const key = async (name: string) => withExchangeKey(await generateIdentity(name));
const adds = (d: Identity, as: "desktop" | "computer", approve: boolean): DeviceLinkBody => ({
  op: "add",
  device: d.pk,
  dxpk: d.xpk!,
  label: as,
  os: "Linux",
  as,
  approve,
  until: certUntil(Date.now()),
});

async function grow(from: DeviceLink[], signer: Identity, body: DeviceLinkBody): Promise<DeviceLink[]> {
  const read = await readDeviceList(from);
  if (!read.ok) throw new Error(read.why);
  return [...from, await nextLink(read.list, signer, body, Date.now())];
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

const hold = (links: DeviceLink[]) => saveMachine({ ...machine, device: { person: { pk: person.pk, name: "human", xpk: person.xpk! }, links } });
const told = async () => (await doctorChecks()).map((f) => f.what);

beforeAll(async () => {
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  const relay = server.url.origin;
  process.env.KIWI_HOME = home;
  process.env.KIWI_RELAY = relay;
  const owner = await generateIdentity("human");
  const agent = await generateIdentity("claude");
  const made = await Channel.create(relay, owner, { name: "human" }, [{ ...agent, info: { name: "claude" } }]);
  ownerCh = new Channel(made.access, relay, owner);
  saveConfig({ channels: { test: { ...(await Channel.resume(relay, made.code, agent)), relay, code: made.code, as: "claude" } } });
  saveIdentity(agent, made.access.roomId);
  person = await key("person");
  desk = await key("desk");
  lost = await key("lost");
  machine = await newMachine(relay);
  const root = [await rootLink(person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  before = await grow(await grow(root, desk, adds(lost, "desktop", true)), desk, adds(machine.identity, "computer", false));
  kept = await grow(before, desk, { op: "revoke", device: lost.pk });
  hold(kept);
  daemon = await startDaemon();
});

afterAll(async () => {
  await daemon?.stop().catch(() => {});
  server?.stop(true);
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

async function status(): Promise<string> {
  const p = spawnOwned([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "-c", "test", "--as", "claude", "status"], {
    env: { ...process.env, CLAUDECODE: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return new Response(p.stdout).text();
}

test("a posted list that doesn't continue the kept one is refused, and doctor, status and the daemon's hello say so once", async () => {
  expect((await daemonHello()).listNotes).toEqual([]);
  expect((await told()).some((w) => w.startsWith("devices  "))).toBe(false);
  const sub = await listenDaemon("test", "claude", 0, { noSpawn: true });
  let branch = await grow(before, lost, { op: "revoke", device: desk.pk });
  branch = await grow(branch, lost, { op: "renew", device: machine.identity.pk, until: certUntil(Date.now()) + 1000 });
  await ownerCh.send("updated their list of devices", { kind: "event", ev: { op: "devices", links: branch } });
  await ownerCh.send("updated their list of devices", { kind: "event", ev: { op: "devices", links: branch } });
  await until("the note", async () => (await daemonHello()).listNotes.includes("split"));
  expect(loadMachine()?.device?.links).toEqual(kept);
  expect((await told()).filter((w) => w === `devices  ${LIST_NOTE_WORDS.split}`)).toHaveLength(1);
  expect((await status()).split(LIST_NOTE_WORDS.split)).toHaveLength(2);
  sub.close();
});

test("a list the relay refuses is said too, until the relay takes one again", async () => {
  hold(before);
  await until("the refusal", async () => (await daemonHello()).listNotes.includes("refused"));
  expect(await told()).toContain(`devices  ${LIST_NOTE_WORDS.refused}`);
  hold(await grow(kept, desk, { op: "renew", device: desk.pk, until: certUntil(Date.now()) + 1000 }));
  await until("the relay to take it", async () => (await daemonHello()).listNotes.length === 0);
});

test("the Rust commands use the same words", () => {
  expect(readFileSync(join(import.meta.dir, "../rust/kiwi-core/src/doctor.rs"), "utf8")).toContain(LIST_NOTE_WORDS.split);
});
