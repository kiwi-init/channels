// This computer's key (machine.json). `kiwi login` adds its person's device list and, when the app
// holding their person key approved it, their cert (src/login.ts); agents started here then carry a
// computer or device claim in their join requests (computerClaimFor).

import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { home, writePrivate } from "./config.ts";
import { canonical, generateIdentity, type Identity } from "@kiwi/core/identity.ts";
import { claimDevice, continuesList, listedComputer, readDeviceList, standingIn, vouchKeep, type DeviceClaim, type DeviceLink, type DeviceList, type Standing } from "@kiwi/core/devices.ts";
import type { DeviceKeep } from "@kiwi/core/protocol.ts";
import { claimComputer, type ComputerClaim, type MachineCert } from "@kiwi/core/person.ts";

export interface EnrolledDevice {
  person: { pk: string; name: string; xpk: string };
  links: DeviceLink[];
  split?: ListSplit;
  branches?: DeviceLink[][];
}

type ListSplit = { kind: "open"; at: number; fork: string } | { kind: "past"; fork: string };

export interface MachineFile {
  identity: Identity;
  label: string;
  relay: string;
  device?: EnrolledDevice;
  removedBy?: string;
}

const BRANCHES_MAX = 16;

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
  const label = (hostname().replace(/\.local$/, "") || "This computer").slice(0, 60);
  return { identity: await generateIdentity("machine"), label, relay };
}

const listsOf = (d: EnrolledDevice): DeviceLink[][] => [d.links, ...(d.branches ?? [])];

const denied = (d: EnrolledDevice, pk: string): boolean => standingIn(listsOf(d), pk) !== null;

export async function trustedList(d: EnrolledDevice): Promise<DeviceList | null> {
  const read = await readDeviceList(d.links);
  return read.ok ? { ...read.list, devices: read.list.devices.filter((x) => !denied(d, x.device)) } : null;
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
  const device = m.device?.links.length && !denied(m.device, m.identity.pk) ? await claimDevice(m.identity, m.device.links, roomId, agentPk) : undefined;
  return computer || device ? { ...(computer ? { computer } : {}), ...(device ? { device } : {}) } : undefined;
}

export async function keepProof(roomId: string, agents: readonly { pk: string; from: string }[]): Promise<{ links: DeviceLink[]; keep: DeviceKeep } | null> {
  const m = loadMachine();
  if (!m?.device?.links.length || !agents.length) return null;
  const { links } = m.device;
  const list = await trustedList(m.device);
  if (!list || !listedComputer(list, m.identity.pk)) return null;
  const vouched = await Promise.all(agents.map(async (a) => ({ pk: a.pk, vouch: (await vouchKeep(m.identity, links, roomId, a.pk, a.from)).vouch })));
  return { links, keep: { device: m.identity.pk, agents: vouched } };
}

export type TakenList = "longer" | "revoked" | "split" | "heard" | null;

export function listSplit(): boolean {
  try {
    const device = loadMachine()?.device;
    if (!device) return false;
    const listed = device.links.flatMap((l) => (l.op === "add" ? [l.device] : []));
    return device.split?.kind === "open" || (!!device.branches?.length && listed.some((pk) => standingIn(listsOf(device), pk) === "paused"));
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

const STANDINGS: readonly Standing[] = [null, "paused", "removed"];

const rank = (lists: readonly (readonly DeviceLink[])[], pk: string): number => STANDINGS.indexOf(standingIn(lists, pk));

function withBranch(d: EnrolledDevice, links: DeviceLink[], me: string): EnrolledDevice {
  const branches = d.branches ?? [];
  if (branches.some((b) => continuesList(b, links))) return d;
  const next = { ...d, branches: [...branches.filter((b) => !continuesList(links, b)), links] };
  const known = new Set([me, ...d.links.map((l) => l.device)]);
  const says = [...known].some((pk) => rank(listsOf(next), pk) > rank(listsOf(d), pk));
  return says && next.branches.length <= BRANCHES_MAX ? next : d;
}

const waits = (next: EnrolledDevice, from: number): boolean =>
  !!next.branches?.length && next.links.slice(from).some((l) => (l.op === "add" || l.op === "approve") && !next.links.some((x) => x.op === "revoke" && x.device === l.pk) && denied(next, l.pk));

function cutOff(m: MachineFile, person: string): MachineFile {
  const next: MachineFile = { ...m, removedBy: person };
  delete next.device;
  return next;
}

export async function adoptedDevice(m: MachineFile, person: EnrolledDevice["person"], links: DeviceLink[]): Promise<EnrolledDevice> {
  const removed = "this computer was removed from those devices: run kiwi unpair here, then pair it again";
  if (m.removedBy === person.pk) throw new Error(removed);
  const fresh: EnrolledDevice = { person, links };
  if (m.device?.person.pk !== person.pk || !(await readDeviceList(m.device.links)).ok) return fresh;
  const device = listsOf(m.device)
    .filter((b) => !continuesList(links, b))
    .reduce((d, b) => withBranch(d, b, m.identity.pk), fresh);
  if (denied(device, m.identity.pk)) throw new Error(removed);
  return device;
}

async function takeNow(links: unknown): Promise<TakenList> {
  if (!Array.isArray(links)) return null;
  const m = loadMachine() as (MachineFile & { cert?: MachineCert; person?: EnrolledDevice["person"] }) | null;
  const certified = m?.cert && m.person?.pk === m.cert.pk && m.cert.machine === m.identity.pk ? m.person : null;
  if (!m || (!m.device && !certified)) return null;
  const read = await readDeviceList(links);
  if (!read.ok || read.list.person !== (m.device?.person ?? certified)?.pk) return null;
  const given = links as DeviceLink[];
  const me = m.identity.pk;
  if (!m.device) {
    if (!certified || m.removedBy === certified.pk) return null;
    if (read.list.revoked.includes(me)) {
      saveMachine(cutOff(m, certified.pk));
      return "revoked";
    }
    if (!listedComputer(read.list, me)) return null;
    saveMachine({ ...m, device: { person: certified, links: given } });
    return "longer";
  }
  const was = m.device;
  const kept = await readDeviceList(was.links);
  if (kept.ok && continuesList(was.links, links)) return null;
  const { split, ...rest } = was;
  const longer: EnrolledDevice = { ...rest, links: given, ...(split ? { split: { kind: "past", fork: split.fork } } : {}) };
  if (!kept.ok || (continuesList(links, was.links) && !waits(longer, was.links.length))) {
    if (standingIn(listsOf(longer), me) === "removed") {
      saveMachine(cutOff(m, read.list.person));
      return "revoked";
    }
    saveMachine({ ...m, device: longer });
    return "longer";
  }
  const heard = withBranch(was, given, me);
  if (standingIn(listsOf(heard), me) === "removed") {
    saveMachine(cutOff(m, read.list.person));
    return "revoked";
  }
  const fork = continuesList(links, was.links) ? null : forkOf(given, was.links);
  const opens = fork !== null && split?.kind !== "open" && split?.fork !== fork;
  if (!opens && heard === was) return null;
  saveMachine({ ...m, device: opens ? { ...heard, split: { kind: "open", at: Date.now(), fork } } : heard });
  return opens ? "split" : "heard";
}
