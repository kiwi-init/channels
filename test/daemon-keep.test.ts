import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channel } from "@kiwi/core/client.ts";
import { certUntil, checkDevice, checkKeep, claimDevice, nextLink, readDeviceList, rootLink, type DeviceClaim, type DeviceLink, type DeviceLinkBody } from "@kiwi/core/devices.ts";
import { generateIdentity, withExchangeKey, type Identity } from "@kiwi/core/identity.ts";
import { mintInvite } from "@kiwi/core/invite.ts";
import { daemonKeep } from "../desktop/src/daemon-client.ts";
import { saveIdentity } from "../src/config/identities.ts";
import { daemonSock, startDaemon, stopDaemon, type Daemon } from "../src/daemon.ts";
import { newMachine, saveMachine, type MachineFile } from "../src/machine.ts";
import { startRelay } from "../src/relay/bun.ts";
import { spawnOwned } from "./owned.ts";
import { kiwiCmd, setupChannel } from "./owner.ts";

setDefaultTimeout(60_000);

const home = mkdtempSync(join(tmpdir(), "kiwi-keep-"));
const dataDir = mkdtempSync(join(tmpdir(), "kiwi-keep-relay-"));
const prevHome = process.env.KIWI_HOME;
let server: ReturnType<typeof startRelay>;
let relay: string;
let daemon: Daemon | undefined;

async function start(): Promise<void> {
  if (!process.env["KIWI_PARITY_BIN"]) {
    daemon = await startDaemon(home);
    return;
  }
  const env = { ...process.env, KIWI_HOME: home, HOME: home, KIWI_RELAY: relay, KIWI_NO_HOOKS: "1", CLAUDECODE: "", CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDE_PROJECT_DIR: "" };
  const code = await spawnOwned(kiwiCmd(["daemon", "start"]), { cwd: home, env, stdout: "ignore", stderr: "ignore" }).exited;
  if (code !== 0) throw new Error(`daemon start exited ${code}`);
}

const key = async (name: string): Promise<Identity> => withExchangeKey(await generateIdentity(name));

async function grow(links: DeviceLink[], signer: Identity, body: DeviceLinkBody): Promise<DeviceLink[]> {
  const read = await readDeviceList(links);
  if (!read.ok) throw new Error(read.why);
  return [...links, await nextLink(read.list, signer, body, Date.now())];
}

const computer = (d: Identity, label: string): DeviceLinkBody => ({ op: "add", device: d.pk, dxpk: d.xpk!, label, os: "Linux", as: "computer", approve: false, until: certUntil(Date.now()) });

const paired = (m: MachineFile, person: Identity, links: DeviceLink[]): MachineFile => ({ ...m, relay, device: { person: { pk: person.pk, name: "owner", xpk: person.xpk! }, links } });

beforeAll(() => {
  process.env.KIWI_HOME = home;
  server = startRelay({ port: 0, hostname: "127.0.0.1", dataDir });
  relay = server.url.origin;
});

afterAll(async () => {
  await daemon?.stop().catch(() => {});
  await stopDaemon(daemonSock(home));
  server.stop(true);
  if (prevHome === undefined) delete process.env.KIWI_HOME;
  else process.env.KIWI_HOME = prevHome;
  for (const d of [home, dataDir]) rmSync(d, { recursive: true, force: true });
});

test("the app was replaced on a computer: its daemon keeps the agents, the old device goes, and they still answer", async () => {
  const s = await setupChannel(relay);
  const [desk, old] = [await key("desk"), await key("old-app")];
  const root = [await rootLink(s.person, { pk: desk.pk, xpk: desk.xpk!, label: "desk", os: "macOS", as: "desktop" })];
  const before = await grow(root, desk, computer(old, "box"));

  const join = async (name: string): Promise<{ id: Identity; requestId: string }> => {
    const id = await key(name);
    const { requestId } = await Channel.requestJoin(relay, s.code, id, { name }, { device: await claimDevice(old, before, s.roomId, id.pk), invite: await mintInvite(s.owner, s.roomId) });
    await s.ownerCh.autoApprove(s.person.pk);
    await Channel.joinStatus(relay, s.code, id, requestId);
    expect((await s.ownerCh.autoApprove(s.person.pk)).map((m) => m.name)).toEqual([name]);
    return { id, requestId };
  };
  const stays = await join("stays");
  const notAsked = await join("not-asked");
  saveIdentity(stays.id, s.roomId);
  saveIdentity(notAsked.id, s.roomId);

  const m = await newMachine(relay);
  const both = await grow(before, desk, computer(m.identity, "box"));
  saveMachine({ ...m, relay });
  await start();
  const ask = [{ pk: stays.id.pk, from: old.pk }];
  expect(await daemonKeep(s.roomId, ask, home)).toBeNull();
  await expect(daemonKeep("not a room", ask, home)).rejects.toThrow("keep needs");
  await expect(daemonKeep(s.roomId, [], home)).rejects.toThrow("keep needs");

  saveMachine(paired(m, s.person, both));
  const got = await daemonKeep(s.roomId, ask, home);
  if (!got) throw new Error("the daemon gave no proof");
  expect(got.links).toEqual(both);
  expect(got.keep.device).toBe(m.identity.pk);
  expect(got.keep.agents.map((a) => a.pk)).toEqual([stays.id.pk]);
  const claim: DeviceClaim = { links: got.links, device: got.keep.device, vouch: got.keep.agents[0]!.vouch };
  expect(await checkKeep(claim, s.roomId, stays.id.pk, old.pk)).toMatchObject({ person: s.person.pk, device: { device: m.identity.pk, as: "computer" } });
  expect(await checkKeep(claim, s.roomId, notAsked.id.pk, old.pk)).toBeNull();
  expect(await checkKeep(claim, s.roomId, stays.id.pk, m.identity.pk)).toBeNull();
  expect(await checkKeep(claim, "0".repeat(32), stays.id.pk, old.pk)).toBeNull();
  expect(await checkDevice(claim, s.roomId, stays.id.pk)).toBeNull();

  const after = await readDeviceList(await grow(both, desk, { op: "revoke", device: old.pk }));
  if (!after.ok) throw new Error(after.why);
  expect((await s.ownerCh.cutDevices(after.list, { [stays.id.pk]: claim })).map((x) => x.name)).toEqual(["not-asked"]);
  expect((await s.ownerCh.members()).find((x) => x.pk === stays.id.pk)).toMatchObject({ active: true, from: { pk: m.identity.pk, label: "box" } });

  const agent = new Channel(await Channel.resume(relay, s.code, stays.id), relay, stays.id);
  const asked = await s.ownerCh.send("are you still there?", { kind: "msg" });
  expect((await agent.history(0)).messages.some((x) => x.seq === asked && x.body === "are you still there?")).toBe(true);
  await agent.send("still here", { kind: "msg" });
  expect((await s.ownerCh.history(0)).messages.some((x) => x.pk === stays.id.pk && x.body === "still here" && x.sigOk)).toBe(true);
  await expect(Channel.resume(relay, s.code, notAsked.id)).rejects.toThrow();
  await s.ownerCh.close();
});
