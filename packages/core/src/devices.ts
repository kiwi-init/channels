import { clean } from "./cert-text.ts";
import { b64url } from "./crypto.ts";
import { canonical, sign, signText, verify, verifyText, type Identity } from "./identity.ts";

const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const LABEL_MAX = 64;
const OS_MAX = 32;
const DAY_MS = 86_400_000;
const DEVICE_CERT_DAYS = 90;
export const DEVICE_LIST_MAX = 1024;
const RENEW_WITHIN_DAYS = 14;

type DeviceKind = "desktop" | "phone" | "computer";
const KINDS: readonly DeviceKind[] = ["desktop", "phone", "computer"];

export type DeviceLinkBody =
  | { op: "add"; device: string; dxpk: string; label: string; os: string; as: DeviceKind; approve: boolean; until: number }
  | { op: "approve"; device: string }
  | { op: "renew"; device: string; until: number }
  | { op: "revoke"; device: string };

interface LinkHead {
  kind: "kiwi-device-link";
  v: 1;
  person: string;
  seq: number;
  prev: string | null;
  at: number;
}

export type DeviceLink = LinkHead & DeviceLinkBody & { pk: string; sig: string };

export interface Device {
  device: string;
  dxpk: string;
  label: string;
  os: string;
  as: DeviceKind;
  approve: boolean;
  until: number;
  seq: number;
}

interface Revoke {
  device: string;
  label: string;
  as: DeviceKind;
  approve: boolean;
  by: string;
  seq: number;
  at: number;
  older: boolean;
}

export interface DeviceList {
  person: string;
  version: number;
  head: string;
  devices: Device[];
  revoked: string[];
  revokes: Revoke[];
  from?: ListSet;
}

export interface ListSet {
  links: DeviceLink[];
  branches: DeviceLink[][];
}

export type ReadList = { ok: true; list: DeviceList } | { ok: false; why: string };

const FIELDS: Record<DeviceLink["op"], string> = {
  add: "approve,as,at,device,dxpk,kind,label,op,os,person,pk,prev,seq,sig,until,v",
  approve: "at,device,kind,op,person,pk,prev,seq,sig,v",
  renew: "at,device,kind,op,person,pk,prev,seq,sig,until,v",
  revoke: "at,device,kind,op,person,pk,prev,seq,sig,v",
};

async function digest(link: DeviceLink): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(link)))));
}

export const certUntil = (at: number): number => at + DEVICE_CERT_DAYS * DAY_MS;

export function rootLink(person: Identity, first: { pk: string; xpk: string; label: string; os: string; as: "desktop" | "phone" }, at = Date.now()): Promise<DeviceLink> {
  return sign(person, {
    kind: "kiwi-device-link" as const,
    v: 1 as const,
    person: person.pk,
    seq: 1,
    prev: null,
    at,
    op: "add" as const,
    device: first.pk,
    dxpk: first.xpk,
    label: clean(first.label, LABEL_MAX) || "a device",
    os: clean(first.os, OS_MAX),
    as: first.as,
    approve: true,
    until: certUntil(at),
  });
}

export function nextLink(list: DeviceList, signer: Identity, body: DeviceLinkBody, at = Date.now()): Promise<DeviceLink> {
  const head: LinkHead = { kind: "kiwi-device-link", v: 1, person: list.person, seq: list.version + 1, prev: list.head, at };
  const tidy: DeviceLinkBody = body.op === "add" ? { ...body, label: clean(body.label, LABEL_MAX) || "a device", os: clean(body.os, OS_MAX) } : body;
  return sign(signer, { ...head, ...tidy });
}

function shapeOf(x: Partial<DeviceLink> & Record<string, unknown>): string | null {
  if (x.kind !== "kiwi-device-link" || x.v !== 1) return "not a device link";
  if (typeof x.op !== "string" || !(x.op in FIELDS)) return "an unknown device-list op";
  if (Object.keys(x).sort().join(",") !== FIELDS[x.op as DeviceLink["op"]]) return "a device link with fields it shouldn't have";
  if (typeof x.person !== "string" || !KEY_RE.test(x.person) || typeof x.pk !== "string" || !KEY_RE.test(x.pk)) return "a device link with a bad key";
  if (!Number.isSafeInteger(x.seq) || !Number.isSafeInteger(x.at)) return "a device link with a bad number";
  if (x.prev !== null && typeof x.prev !== "string") return "a device link with a bad chain";
  if (typeof x.device !== "string" || !KEY_RE.test(x.device) || x.device === x.person) return "a device link naming a bad device";
  if (x.op === "add") {
    if (typeof x.dxpk !== "string" || !KEY_RE.test(x.dxpk)) return "a device link with a bad exchange key";
    if (typeof x.label !== "string" || x.label.length > LABEL_MAX || typeof x.os !== "string" || x.os.length > OS_MAX) return "a device link with a bad label";
    if (!KINDS.includes(x.as as DeviceKind) || typeof x.approve !== "boolean") return "a device link with a bad kind";
  }
  if ((x.op === "add" || x.op === "renew") && !Number.isSafeInteger(x.until)) return "a device link with a bad expiry";
  return null;
}

export async function readDeviceList(links: readonly unknown[]): Promise<ReadList> {
  if (!links.length) return { ok: false, why: "an empty device list" };
  if (links.length > DEVICE_LIST_MAX) return { ok: false, why: "a device list longer than any person needs" };
  const devices = new Map<string, Device>();
  const revoked = new Set<string>();
  const revokes: Revoke[] = [];
  let person = "";
  let head = "";
  let version = 0;
  for (const raw of links) {
    if (!raw || typeof raw !== "object") return { ok: false, why: "not a device link" };
    const link = raw as DeviceLink;
    const bad = shapeOf(link as Partial<DeviceLink> & Record<string, unknown>);
    if (bad) return { ok: false, why: bad };
    if (!(await verify(link))) return { ok: false, why: `link ${link.seq} isn't signed by the key it names` };
    if (version === 0) {
      if (link.seq !== 1 || link.prev !== null || link.op !== "add") return { ok: false, why: "a device list starts with the person adding a first device" };
      if (link.pk !== link.person) return { ok: false, why: "a device list's first link is signed by the person key" };
      if (link.as === "computer") return { ok: false, why: "a computer can't be the first device" };
      person = link.person;
    } else {
      if (link.person !== person) return { ok: false, why: `link ${link.seq} is for another person` };
      if (link.seq !== version + 1 || link.prev !== head) return { ok: false, why: `link ${link.seq} doesn't follow link ${version}` };
      const why = refusal(link, devices, revoked, person);
      if (why) return { ok: false, why: `link ${link.seq}: ${why}` };
      if (link.op === "revoke") {
        const target = devices.get(link.device)!;
        const signer = devices.get(link.pk);
        revokes.push({ device: target.device, label: target.label, as: target.as, approve: target.approve, by: link.pk, seq: link.seq, at: link.at, older: !!signer && target.seq < signer.seq });
      }
    }
    apply(link, devices, revoked);
    version = link.seq;
    head = await digest(link);
  }
  return { ok: true, list: { person, version, head, devices: [...devices.values()], revoked: [...revoked], revokes } };
}

function refusal(link: DeviceLink, devices: ReadonlyMap<string, Device>, revoked: ReadonlySet<string>, person: string): string | null {
  const signer = devices.get(link.pk);
  const byPerson = link.pk === person;
  const approver = byPerson || (!!signer && signer.approve && signer.as !== "computer" && signer.until > link.at);
  if (!approver) return "signed by a key that may not change this person's devices";
  const target = devices.get(link.device);
  switch (link.op) {
    case "add":
      if (target || revoked.has(link.device)) return "that device is already listed, or was revoked";
      if (link.approve && link.as !== "desktop" && !byPerson) return "only a desktop is added able to approve";
      if (!(link.until > link.at && link.until <= certUntil(link.at) + DAY_MS)) return "an expiry outside 90 days";
      return null;
    case "approve":
      if (!target) return "that device isn't listed";
      if (target.as === "computer") return "a computer never approves devices";
      if (!byPerson && signer?.as !== "desktop") return "only a desktop or the person key grants approval";
      return null;
    case "renew":
      if (!target) return "that device isn't listed";
      if (!(link.until > target.until && link.until <= certUntil(link.at) + DAY_MS)) return "a renewal outside 90 days";
      return null;
    case "revoke":
      if (!target) return "that device isn't listed";
      return null;
  }
}

function apply(link: DeviceLink, devices: Map<string, Device>, revoked: Set<string>): void {
  switch (link.op) {
    case "add":
      devices.set(link.device, { device: link.device, dxpk: link.dxpk, label: link.label, os: link.os, as: link.as, approve: link.approve, until: link.until, seq: link.seq });
      return;
    case "approve": {
      const d = devices.get(link.device);
      if (d) devices.set(link.device, { ...d, approve: true });
      return;
    }
    case "renew": {
      const d = devices.get(link.device);
      if (d) devices.set(link.device, { ...d, until: link.until });
      return;
    }
    case "revoke":
      devices.delete(link.device);
      revoked.add(link.device);
      return;
  }
}

export function currentDevice(list: DeviceList, pk: string, now = Date.now()): Device | null {
  const d = list.devices.find((x) => x.device === pk);
  return d && d.until > now ? d : null;
}

export function approvingDevice(list: DeviceList, pk: string, now = Date.now()): Device | null {
  const d = currentDevice(list, pk, now);
  return d && d.approve && d.as !== "computer" ? d : null;
}

export const speaksForPerson = (list: DeviceList, pk: string, now = Date.now()): boolean => pk === list.person || !!approvingDevice(list, pk, now);

export const isNewerList = (next: DeviceList, kept: DeviceList): boolean => next.version > kept.version;

export const continuesList = (next: readonly unknown[], kept: readonly unknown[]): boolean => kept.length <= next.length && kept.every((l, i) => canonical(l) === canonical(next[i]));

export type Standing = "removed" | "paused" | null;

type Links = readonly DeviceLink[];

interface Indexed {
  links: Links;
  revokes: ReadonlyMap<string, number>;
}

function sharedLength(a: Links, b: Links): number {
  const i = a.findIndex((l, at) => l.sig !== b[at]?.sig);
  return i < 0 ? a.length : i;
}

function addersPast(links: Links, shared: number): Map<string, string> {
  const by = new Map<string, string>();
  for (const l of links.slice(shared)) if (l.op === "add") by.set(l.device, by.get(l.pk) ?? l.pk);
  return by;
}

const indexed = (links: Links): Indexed => ({ links, revokes: new Map(links.flatMap((l, at) => (l.op === "revoke" ? [[l.device, at] as const] : []))) });

function disputedIn(list: Indexed, other: Indexed): string[] {
  const shared = sharedLength(list.links, other.links);
  const adders = addersPast(list.links, shared);
  return [...list.revokes].flatMap(([device, at]) => {
    if (at < shared) return [];
    const signer = list.links[at]!.pk;
    return (other.revokes.get(adders.get(signer) ?? signer) ?? -1) >= shared ? [device] : [];
  });
}

export function standingsIn(lists: readonly Links[]): Map<string, "removed" | "paused"> {
  const all = lists.map(indexed);
  const out = new Map<string, "removed" | "paused">();
  for (const list of all) {
    const disputed = new Set(all.flatMap((other) => (other === list ? [] : disputedIn(list, other))));
    for (const device of list.revokes.keys()) if (!disputed.has(device) || !out.has(device)) out.set(device, disputed.has(device) ? "paused" : "removed");
  }
  return out;
}

export const standingIn = (lists: readonly Links[], pk: string): Standing => standingsIn(lists).get(pk) ?? null;

export interface Held {
  devices: ReadonlyMap<string, string>;
  approvals: ReadonlyMap<string, string>;
}

function answersFrom(kept: Links, branches: readonly Links[]): Map<string, number> {
  const from = new Map<string, number>();
  for (const b of branches) {
    const shared = sharedLength(kept, b);
    for (const l of b.slice(shared)) if (l.op === "revoke") from.set(l.device, Math.min(shared, from.get(l.device) ?? shared));
  }
  return from;
}

export function heldIn(kept: Links, branches: readonly Links[]): Held {
  const from = answersFrom(kept, branches);
  const devices = new Map<string, string>();
  const approvals = new Map<string, string>();
  const roots = new Map<string, string>();
  const approvers = new Set<string>();
  for (const [at, l] of kept.entries()) {
    const root = roots.get(l.pk) ?? ((from.get(l.pk) ?? Infinity) <= at ? l.pk : null);
    if (l.op === "add") {
      if (root) devices.set(l.device, root);
      if (root) roots.set(l.device, root);
      if (l.approve) approvers.add(l.device);
    } else if (l.op === "approve") {
      if (root && !approvers.has(l.device)) {
        approvals.set(l.device, root);
        if (!roots.has(l.device)) roots.set(l.device, root);
      } else if (!root && approvals.delete(l.device) && !devices.has(l.device)) roots.delete(l.device);
      approvers.add(l.device);
    } else if (l.op === "revoke") {
      devices.delete(l.device);
      approvals.delete(l.device);
      if (root || (from.get(l.device) ?? Infinity) > at) continue;
      from.delete(l.device);
      for (const m of [devices, approvals, roots]) for (const [device, by] of m) if (by === l.device) m.delete(device);
    }
  }
  return { devices, approvals };
}

export function honouredList(list: DeviceList, links: Links, branches: readonly Links[]): DeviceList {
  if (!branches.length) return list;
  const standings = standingsIn([links, ...branches]);
  const held = heldIn(links, branches);
  const devices = list.devices.filter((d) => !standings.has(d.device) && !held.devices.has(d.device));
  return {
    ...list,
    devices: devices.map((d) => (held.approvals.has(d.device) ? { ...d, approve: false } : d)),
    revoked: [...standings].flatMap(([device, standing]) => (standing === "removed" ? [device] : [])),
  };
}

export const deniedIn = (set: ListSet, pk: string): boolean => standingIn([set.links, ...set.branches], pk) !== null || heldIn(set.links, set.branches).devices.has(pk);

export const DEVICE_BRANCHES_MAX = 16;
const BRANCHES_PER_DEVICE = 4;
const BY_PERSON = -1;

interface Effect {
  standings: ReadonlyMap<string, "removed" | "paused">;
  held: Held;
}

const effectOf = (kept: Links, branches: readonly Links[]): Effect => ({ standings: standingsIn([kept, ...branches]), held: heldIn(kept, branches) });

const rises = (was: Effect, now: Effect, pk: string): boolean => now.standings.get(pk) !== was.standings.get(pk) && was.standings.get(pk) !== "removed";

function newlyHeld(was: Held, now: Held): Set<string> {
  const past = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>) => [...after].flatMap(([device, root]) => (before.has(device) ? [] : [root]));
  return new Set([...past(was.devices, now.devices), ...past(was.approvals, now.approvals)]);
}

function removersIn(kept: Links, was: Effect, now: Effect, branch: Links, me: string | null): number[] {
  const shared = sharedLength(kept, branch);
  const added = new Map(kept.flatMap((l, at) => (l.op === "add" ? [[l.device, at] as const] : [])));
  const adders = addersPast(branch, shared);
  const holds = newlyHeld(was.held, now.held);
  const signers = branch
    .slice(shared)
    .filter((l) => l.op === "revoke" && (l.device === me || added.has(l.device)) && (rises(was, now, l.device) || holds.has(l.device)))
    .map((l) => (l.pk === l.person ? BY_PERSON : (added.get(adders.get(l.pk) ?? l.pk) ?? kept.length)));
  return [...new Set(signers)].sort((a, b) => a - b);
}

function chargedTo(kept: Links, branches: readonly Links[], me: string | null): number[] {
  const charged: number[] = [];
  let was = effectOf(kept, []);
  for (const [i, b] of branches.entries()) {
    const now = effectOf(kept, branches.slice(0, i + 1));
    const free = removersIn(kept, was, now, b, me).find((s) => s === BY_PERSON || charged.filter((c) => c === s).length < BRANCHES_PER_DEVICE);
    charged.push(free ?? Infinity);
    was = now;
  }
  return charged;
}

export function addBranch(kept: readonly DeviceLink[], branches: readonly DeviceLink[][], links: DeviceLink[], me: string | null = null): DeviceLink[][] | null {
  if (!removersIn(kept, effectOf(kept, branches), effectOf(kept, [...branches, links]), links, me).length) return null;
  const next = [...branches.filter((b) => !continuesList(links, b)), links];
  const ages = chargedTo(kept, next, me);
  if (ages.at(-1) === Infinity) return null;
  if (next.length <= DEVICE_BRANCHES_MAX) return next;
  const out = ages.lastIndexOf(Math.max(...ages));
  return out === next.length - 1 ? null : next.filter((_, i) => i !== out);
}

export function joinList(set: ListSet, links: DeviceLink[], me: string | null = null): ListSet {
  if (continuesList(set.links, links)) return set;
  if (continuesList(links, set.links)) return { ...set, links };
  const branches = addBranch(set.links, set.branches, links, me);
  return branches ? { ...set, branches } : set;
}

export const adoptList = (set: ListSet, links: DeviceLink[], me: string | null = null): ListSet =>
  [set.links, ...set.branches].reduce((next, b) => joinList(next, b, me), { links, branches: [] } as ListSet);

function honouredSet(set: ListSet, list: DeviceList, branches: readonly DeviceList[]): DeviceList {
  const said = new Map([...branches, list].flatMap((l) => l.revokes.map((r) => [r.device, r] as const)));
  return { ...honouredList(list, set.links, set.branches), revokes: [...said.values()], from: set };
}

export async function readListSet(links: readonly DeviceLink[], branches: readonly (readonly DeviceLink[])[]): Promise<DeviceList | null> {
  const [main, ...rest] = await Promise.all([links, ...branches].map((l) => readDeviceList(l)));
  if (!main?.ok) return null;
  const { person } = main.list;
  const sound = rest.flatMap((r, i) => (r.ok && r.list.person === person ? [{ links: [...branches[i]!], list: r.list }] : []));
  return honouredSet(
    { links: [...links], branches: sound.map((b) => b.links) },
    main.list,
    sound.map((b) => b.list),
  );
}

export async function mergeLists(sets: readonly ListSet[], own: ListSet | null = null): Promise<Map<string, DeviceList>> {
  const reads = new Map<DeviceLink[], DeviceList>();
  const merged = new Map<string, ListSet>();
  const read = async (links: DeviceLink[]): Promise<DeviceList | null> => {
    const known = merged.get(links[0]?.person ?? "");
    if (known && continuesList(known.links, links)) return reads.get(known.links)!;
    const got = await readDeviceList(links);
    if (got.ok) reads.set(links, got.list);
    return got.ok ? got.list : null;
  };
  let mine: string | null = null;
  for (const set of own ? [own, ...sets] : sets) {
    const main = await read(set.links);
    if (!main) continue;
    const { person } = main;
    if (set === own) mine = person;
    const was = merged.get(person);
    if (!was) merged.set(person, { links: set.links, branches: [] });
    else merged.set(person, person !== mine && set.links.length > was.links.length ? adoptList(was, set.links) : joinList(was, set.links));
    for (const b of set.branches) if ((await read(b))?.person === person) merged.set(person, joinList(merged.get(person)!, b));
  }
  return new Map(
    [...merged].map(([person, set]) => [
      person,
      honouredSet(
        set,
        reads.get(set.links)!,
        set.branches.map((b) => reads.get(b)!),
      ),
    ]),
  );
}

export function listedComputer(list: DeviceList, pk: string, now = Date.now()): Device | null {
  const d = currentDevice(list, pk, now);
  return d && d.as === "computer" ? d : null;
}

export function runnerHosts(list: DeviceList, links: readonly DeviceLink[]): Map<string, string> {
  const addedBy = new Map<string, string>();
  for (const l of links) if (l.op === "add") addedBy.set(l.device, l.pk);
  const byId = new Map(list.devices.map((d) => [d.device, d]));
  const hosts = new Map<string, string>();
  for (const d of list.devices) {
    if (d.as !== "computer") continue;
    const host = byId.get(addedBy.get(d.device) ?? "");
    if (host && host.as === "desktop" && host.label === d.label) hosts.set(d.device, host.device);
  }
  return hosts;
}

export const dueForRenewal = (list: DeviceList, now = Date.now()): Device[] => list.devices.filter((d) => d.until > now && d.until - now <= RENEW_WITHIN_DAYS * DAY_MS);

function newestList(a: DeviceList | undefined, b: DeviceList | undefined): DeviceList | undefined {
  if (!a || !b) return a ?? b;
  if (a.person !== b.person) throw new Error("two device lists of different people");
  return isNewerList(b, a) ? b : a;
}

export async function newestLists(candidates: readonly unknown[], known: ReadonlyMap<string, DeviceList> = new Map()): Promise<Map<string, DeviceList>> {
  const out = new Map(known);
  for (const links of candidates) {
    if (!Array.isArray(links)) continue;
    const read = await readDeviceList(links);
    if (read.ok) out.set(read.list.person, newestList(out.get(read.list.person), read.list)!);
  }
  return out;
}

export interface DeviceClaim {
  links: DeviceLink[];
  device: string;
  vouch: string;
}

const deviceVouch = (roomId: string, memberPk: string) => `kiwi-device\n${roomId}\n${memberPk}`;

export async function claimDevice(device: Identity, links: DeviceLink[], roomId: string, memberPk: string): Promise<DeviceClaim> {
  return { links, device: device.pk, vouch: await signText(device, deviceVouch(roomId, memberPk)) };
}

interface CheckedDevice {
  person: string;
  version: number;
  device: Device;
}

export function checkDevice(c: unknown, roomId: string, memberPk: string, newer?: (person: string) => DeviceList | undefined, now = Date.now()): Promise<CheckedDevice | null> {
  return checkVouch(c, deviceVouch(roomId, memberPk), newer, now);
}

const keepVouch = (roomId: string, agentPk: string, fromPk: string) => `kiwi-keep\n${roomId}\n${agentPk}\n${fromPk}`;

export async function vouchKeep(computer: Identity, links: DeviceLink[], roomId: string, agentPk: string, fromPk: string): Promise<DeviceClaim> {
  return { links, device: computer.pk, vouch: await signText(computer, keepVouch(roomId, agentPk, fromPk)) };
}

export function checkKeep(c: unknown, roomId: string, agentPk: string, fromPk: string, newer?: (person: string) => DeviceList | undefined, now = Date.now()): Promise<CheckedDevice | null> {
  return checkVouch(c, keepVouch(roomId, agentPk, fromPk), newer, now);
}

async function judgedBy(known: DeviceList | undefined, claimed: DeviceList, links: DeviceLink[]): Promise<DeviceList | null> {
  if (!known) return claimed;
  if (!known.from) return isNewerList(known, claimed) ? known : claimed;
  const { from } = known;
  if (continuesList(from.links, links)) return known;
  return isNewerList(known, claimed) ? readListSet(from.links, [links, ...from.branches]) : readListSet(links, [from.links, ...from.branches]);
}

async function checkVouch(c: unknown, text: string, newer?: (person: string) => DeviceList | undefined, now = Date.now()): Promise<CheckedDevice | null> {
  if (!c || typeof c !== "object") return null;
  const claim = c as Partial<DeviceClaim>;
  if (!Array.isArray(claim.links) || typeof claim.device !== "string" || typeof claim.vouch !== "string") return null;
  const read = await readDeviceList(claim.links);
  if (!read.ok) return null;
  const list = await judgedBy(newer?.(read.list.person), read.list, claim.links);
  const d = list && currentDevice(list, claim.device, now);
  if (!d) return null;
  return (await verifyText(d.device, claim.vouch, text)) ? { person: list.person, version: list.version, device: d } : null;
}
