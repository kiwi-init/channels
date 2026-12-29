// This computer's key (machine.json). `kiwi login` adds its person's device list and, when the app
// holding their person key approved it, their cert (src/login.ts); agents started here then carry a
// computer or device claim in their join requests (computerClaimFor).

import { cutText } from "@kiwi/core/whole-text.ts";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { home, writePrivate } from "./config.ts";
import { canonical, generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { claimDevice, continuesList, isNewerList, listedComputer, readDeviceList, vouchKeep, type DeviceClaim, type DeviceLink } from "@kiwi/core/devices.ts";
import type { DeviceKeep } from "@kiwi/core/protocol.ts";
import { claimComputer, type ComputerClaim, type MachineCert } from "@kiwi/core/person.ts";

export interface EnrolledDevice {
  person: { pk: string; name: string; xpk: string };
  links: DeviceLink[];
  split?: ListSplit;
}

type ListSplit = { kind: "open"; at: number; fork: string } | { kind: "past"; fork: string };

export interface MachineFile {
  identity: Identity;
  label: string;
  relay: string;
  device?: EnrolledDevice;
  removedBy?: string;
}

const path = () => join(home(), "machine.json");
const backup = () => `${path()}.bak`;

function readMachine(file: string): MachineFile | null {
  try {
    const m = JSON.parse(readFileSync(file, "utf8")) as Partial<MachineFile>;
    return m && typeof m === "object" && m.identity && typeof m.identity.pk === "string" && typeof m.identity.sk === "string" ? (m as MachineFile) : null;
  } catch {
    return null;
  }
}

export function loadMachine(): MachineFile | null {
  const main = existsSync(path());
  const kept = main ? readMachine(path()) : null;
  if (kept) return kept;
  const saved = existsSync(backup()) ? readMachine(backup()) : null;
  if (saved) {
    writePrivate(path(), JSON.stringify(saved, null, 2) + "\n");
    return saved;
  }
  if (main) throw new Error(`${path()} is unreadable and there is no backup of it: move it aside to make this computer a new key, and pair it again`);
  return null;
}

export function saveMachine(m: MachineFile): void {
  const text = JSON.stringify(m, null, 2) + "\n";
  writePrivate(path(), text);
  writePrivate(backup(), text);
}

/** A fresh machine key, labelled after this computer. */
export async function newMachine(relay: string): Promise<MachineFile> {
  const label = cutText(hostname().replace(/\.local$/, "") || "This computer", 60);
  return { identity: await generateIdentity("machine"), label, relay };
}

/**
 * The claims an agent's join request carries from this computer: the computer claim when its
 * person's app certified it, the device claim when it is one of their devices (both from kiwi
 * login). Undefined when it is neither.
 */
export async function computerClaimFor(roomId: string, agentPk: string): Promise<{ computer?: ComputerClaim; device?: DeviceClaim } | undefined> {
  const m = loadMachine() as (MachineFile & { cert?: MachineCert }) | null;
  if (!m) return undefined;
  const computer = m.cert && m.cert.machine === m.identity.pk ? await claimComputer(m.identity, m.cert, roomId, agentPk) : undefined;
  const device = m.device?.links.length ? await claimDevice(m.identity, m.device.links, roomId, agentPk) : undefined;
  return computer || device ? { ...(computer ? { computer } : {}), ...(device ? { device } : {}) } : undefined;
}

export async function keepProof(roomId: string, agents: readonly { pk: string; from: string }[]): Promise<{ links: DeviceLink[]; keep: DeviceKeep } | null> {
  const m = loadMachine();
  const links = m?.device?.links;
  if (!m || !links?.length || !agents.length) return null;
  const read = await readDeviceList(links);
  if (!read.ok || !listedComputer(read.list, m.identity.pk)) return null;
  const vouched = await Promise.all(agents.map(async (a) => ({ pk: a.pk, vouch: (await vouchKeep(m.identity, links, roomId, a.pk, a.from)).vouch })));
  return { links, keep: { device: m.identity.pk, agents: vouched } };
}

export type TakenList = "longer" | "revoked" | "split" | null;

export function listSplit(): boolean {
  try {
    return loadMachine()?.device?.split?.kind === "open";
  } catch {
    // An unreadable key file has its own finding in kiwi doctor.
    return false;
  }
}

let taking: Promise<unknown> = Promise.resolve();

export function takeDeviceList(links: unknown): Promise<TakenList> {
  const run = taking.then(() => takeNow(links));
  taking = run.catch(() => null);
  return run;
}

const forkOf = (links: readonly DeviceLink[], kept: readonly DeviceLink[]): string => links.find((l, i) => canonical(l) !== canonical(kept[i]))?.sig ?? "";

async function takeNow(links: unknown): Promise<TakenList> {
  if (!Array.isArray(links)) return null;
  const m = loadMachine() as (MachineFile & { cert?: MachineCert; person?: EnrolledDevice["person"] }) | null;
  const certified = m?.cert && m.person?.pk === m.cert.pk && m.cert.machine === m.identity.pk ? m.person : null;
  if (!m || (!m.device && !certified)) return null;
  const read = await readDeviceList(links);
  if (!read.ok || read.list.person !== (m.device?.person ?? certified)?.pk) return null;
  if (!m.device) {
    if (!certified || m.removedBy === certified.pk || !listedComputer(read.list, m.identity.pk)) return null;
    saveMachine({ ...m, device: { person: certified, links: links as DeviceLink[] } });
    return "longer";
  }
  const kept = await readDeviceList(m.device.links);
  if (kept.ok && !continuesList(links, m.device.links)) {
    if (continuesList(m.device.links, links)) return null;
    const fork = forkOf(links as DeviceLink[], m.device.links);
    if (m.device.split?.kind === "open" || m.device.split?.fork === fork) return null;
    saveMachine({ ...m, device: { ...m.device, split: { kind: "open", at: Date.now(), fork } } });
    return "split";
  }
  if (kept.ok && !isNewerList(read.list, kept.list)) return null;
  if (read.list.revoked.includes(m.identity.pk)) {
    const next: MachineFile = { ...m, removedBy: read.list.person };
    delete next.device;
    saveMachine(next);
    return "revoked";
  }
  const { split, ...device } = m.device;
  saveMachine({ ...m, device: { ...device, links: links as DeviceLink[], ...(split ? { split: { kind: "past", fork: split.fork } } : {}) } });
  return "longer";
}
