import type { Keeps } from "@kiwi/core/client/members.ts";
import { adoptList, continuesList, joinList, mergeLists, readDeviceList, readListSet, type DeviceClaim, type DeviceLink, type DeviceList, type ListSet } from "@kiwi/core/devices.ts";
import type { Member } from "@kiwi/core/membership.ts";
import { keepLists } from "./forgotten-computers";
import { KEEP_MAX, type DeviceKeep, type Message } from "@kiwi/core/protocol.ts";

type Cut = Member & { why?: string };

const SEEN_KEY = "mc.devices.seen";
const POSTED_KEY = "mc.devices.posted";
const BRANCHES_KEY = "mc.devices.branches";
const PLACED_KEY = "mc.devices.placed";
const GONE_KEY = "mc.devices.gone";
const KEEP_KEY = "mc.devices.keep";

type Seen = Record<string, { through: number; links: Record<string, DeviceLink[]>; branches?: Record<string, DeviceLink[][]>; keeps?: Record<string, DeviceClaim> }>;

type Placed = Record<string, { seq: number; n: number }>;

const PHONE_READS_BACK = 400;
const REPOST_AFTER = PHONE_READS_BACK / 2;

type Kept = Record<string, { links: DeviceLink[]; keep: DeviceKeep }>;

export interface ListsApi {
  history: (since: number) => Promise<{ messages: Message[] }>;
  cutDevices: (list: DeviceList, keeps: Keeps) => Promise<Cut[]>;
}

export interface GoneApi {
  goneDevices: (list: DeviceList, keeps: Keeps) => Promise<Member[]>;
}

export interface PostApi {
  send: (body: string, opts: { kind: "event"; ev: { op: "devices"; links: DeviceLink[]; branches?: DeviceLink[][]; keep?: DeviceKeep } }) => Promise<number>;
}

const unsaved = new Map<string, string>();

function read<T>(key: string): Partial<T> {
  try {
    const got: unknown = JSON.parse(unsaved.get(key) ?? localStorage.getItem(key) ?? "{}");
    return got && typeof got === "object" && !Array.isArray(got) ? (got as Partial<T>) : {};
  } catch {
    // Storage is off or the value is damaged: start over, the channel logs still hold every list.
    return {};
  }
}

function write(key: string, value: object): void {
  const text = JSON.stringify(value);
  try {
    localStorage.setItem(key, text);
    unsaved.delete(key);
  } catch {
    // Storage is off or full: this value counts until the app closes, so a list that was sent isn't sent again.
    unsaved.set(key, text);
  }
}

type Sets = ReadonlyMap<string, ListSet>;

async function hearing(sets: Map<string, ListSet>, links: DeviceLink[]): Promise<void> {
  const known = sets.get(links[0]?.person ?? "");
  if (known && continuesList(known.links, links)) return;
  const read = await readDeviceList(links);
  if (!read.ok) return;
  const was = sets.get(read.list.person);
  sets.set(read.list.person, !was ? { links, branches: [] } : links.length >= was.links.length ? adoptList(was, links) : joinList(was, links));
}

async function besideIn(sets: Map<string, ListSet>, person: string, branch: DeviceLink[]): Promise<void> {
  const was = sets.get(person);
  if (!was || [was.links, ...was.branches].some((l) => continuesList(l, branch))) return;
  const read = await readDeviceList(branch);
  if (read.ok && read.list.person === person) sets.set(person, joinList(was, branch));
}

export async function postedLists(messages: readonly Message[], into: Sets = new Map()): Promise<Map<string, ListSet>> {
  const out = new Map(into);
  for (const m of messages) {
    if (!m.sigOk || m.kind !== "event" || m.ev?.op !== "devices") continue;
    await hearing(out, m.ev.links);
    for (const b of m.ev.branches ?? []) await besideIn(out, m.ev.links[0]?.person ?? "", b);
  }
  return out;
}

export function postedKeeps(messages: readonly Message[], into: Record<string, DeviceClaim> = {}): Record<string, DeviceClaim> {
  const out = { ...into };
  for (const m of messages) {
    if (!m.sigOk || m.kind !== "event" || m.ev?.op !== "devices" || !m.ev.keep) continue;
    for (const a of m.ev.keep.agents) out[a.pk] = { links: m.ev.links, device: m.ev.keep.device, vouch: a.vouch };
  }
  return out;
}

function keptHere(code: string): Record<string, DeviceClaim> {
  const k = read<Kept>(KEEP_KEY)[code];
  return k ? Object.fromEntries(k.keep.agents.map((a) => [a.pk, { links: k.links, device: k.keep.device, vouch: a.vouch }])) : {};
}

export function keepAgents(code: string, links: DeviceLink[], keep: DeviceKeep): void {
  const all = read<Kept>(KEEP_KEY);
  const was = all[code];
  const agents = new Map((was?.keep.device === keep.device ? was.keep.agents : []).map((a) => [a.pk, a]));
  for (const a of keep.agents) agents.set(a.pk, a);
  write(KEEP_KEY, { ...all, [code]: { links, keep: { device: keep.device, agents: [...agents.values()].slice(-KEEP_MAX) } } });
}

async function setsIn(seen: Seen[string]): Promise<Map<string, ListSet>> {
  const out = new Map<string, ListSet>();
  const stored = Object.entries(seen.links).map(([by, links]) => ({ by, set: { links, branches: seen.branches?.[by] ?? [] } }));
  for (const { by, set } of stored) if (set.links[0]?.person === by) out.set(by, set);
  for (const { by, set } of stored) if (!out.has(by)) for (const links of [set.links, ...set.branches]) await hearing(out, links);
  return out;
}

async function scan(code: string, api: Pick<ListsApi, "history">): Promise<void> {
  const seen = read<Seen>(SEEN_KEY);
  const was = seen[code] ?? { through: 0, links: {} };
  const { messages } = await api.history(was.through);
  const through = messages.reduce((n, m) => Math.max(n, m.seq), was.through);
  if (through === was.through) return;
  const sets = [...(await postedLists(messages, await setsIn(was)))];
  const links = Object.fromEntries(sets.map(([person, set]) => [person, set.links]));
  const branches = Object.fromEntries(sets.flatMap(([person, set]) => (set.branches.length ? [[person, set.branches]] : [])));
  write(SEEN_KEY, { ...read<Seen>(SEEN_KEY), [code]: { through, links, branches, keeps: postedKeeps(messages, was.keeps) } });
}

const cutFor = new Map<string, Map<string, string>>();

const revokedKey = (list: DeviceList): string => [list.version, ...list.revoked].join(" ");

export async function tendLists(code: string, own: ListSet, api: ListsApi): Promise<{ lists: Map<string, DeviceList>; cut: Cut[] }> {
  await scan(code, api);
  const seen = read<Seen>(SEEN_KEY);
  const posted = (await Promise.all(Object.values(seen).map(async (c) => (c ? [...(await setsIn(c)).values()] : [])))).flat();
  const lists = await mergeLists(posted, own.links.length ? own : null);
  keepLists(lists);
  const done = cutFor.get(code) ?? new Map<string, string>();
  cutFor.set(code, done);
  const cut: Cut[] = [];
  const keeps = { ...seen[code]?.keeps, ...keptHere(code) };
  for (const list of lists.values()) {
    if (!list.revoked.length || done.get(list.person) === revokedKey(list)) continue;
    try {
      cut.push(...(await api.cutDevices(list, keeps)));
      done.set(list.person, revokedKey(list));
    } catch {
      // The relay or an older app refused: the lists still decide this pass's joins, and the next pass cuts again.
    }
  }
  return { lists, cut };
}

export interface PlacedApi extends PostApi {
  head: () => Promise<number>;
  members: () => Promise<Pick<Member, "active" | "device">[]>;
}

const desktopChanged = (links: readonly DeviceLink[]): number => {
  const desktops = new Set(links.flatMap((l) => (l.op === "add" && l.as === "desktop" ? [l.device] : [])));
  return links.findLast((l) => desktops.has(l.device))?.seq ?? 0;
};

async function send(code: string, links: readonly DeviceLink[], api: PostApi): Promise<void> {
  const kept = read<Kept>(KEEP_KEY)[code];
  const seq = await api.send("updated their list of devices", {
    kind: "event",
    ev: { op: "devices", links: [...links], ...(kept ? { keep: kept.keep } : {}) },
  });
  write(PLACED_KEY, { ...read<Placed>(PLACED_KEY), [code]: { seq, n: links.length } });
}

export async function placeList(codes: readonly string[], links: readonly DeviceLink[], apiOf: (code: string) => PlacedApi | null, now = Date.now()): Promise<string[]> {
  if (!links.length) return [];
  const got = await readDeviceList(links);
  if (!got.ok) return [];
  const since = desktopChanged(links);
  const behind = new Set(got.list.devices.filter((d) => d.as === "phone" && d.until > now && d.seq < since).map((d) => d.device));
  const placed = read<Placed>(PLACED_KEY);
  const open: { code: string; api: PlacedApi; passed: number; phones: string[] }[] = [];
  const order = [...codes].sort((a, b) => Number(!!placed[b]) - Number(!!placed[a]));
  for (const code of order) {
    if (!behind.size) return [];
    const api = apiOf(code);
    if (!api) continue;
    try {
      const phones = (await api.members()).flatMap((m) => (m.active && m.device?.pk && behind.has(m.device.pk) ? [m.device.pk] : []));
      if (!phones.length) continue;
      const at = placed[code];
      const passed = at && at.n >= since ? (await api.head()) - at.seq : 0;
      if (at && at.n >= since && passed < REPOST_AFTER) for (const p of phones) behind.delete(p);
      else open.push({ code, api, passed, phones });
    } catch {
      // This channel can't be read now: another one may carry the list, or the next pass tries again.
    }
  }
  const sent: string[] = [];
  for (const o of open.sort((a, b) => a.passed - b.passed)) {
    if (!o.phones.some((p) => behind.has(p))) continue;
    try {
      await send(o.code, links, o.api);
    } catch {
      // Not posted: the phones stay behind, so the next channel is tried.
      continue;
    }
    sent.push(o.code);
    for (const p of o.phones) behind.delete(p);
  }
  return sent;
}

export async function postList(code: string, links: readonly DeviceLink[], api: PostApi): Promise<boolean> {
  const head = links.at(-1)?.sig;
  if (!head) return false;
  const told = read<Record<string, number | string>>(POSTED_KEY)[code];
  if (typeof told === "number" ? told >= links.length : told === head) return false;
  await send(code, links, api);
  write(POSTED_KEY, { ...read<Record<string, number | string>>(POSTED_KEY), [code]: head });
  return true;
}

export async function postBranches(code: string, links: readonly DeviceLink[], branches: readonly DeviceLink[][], api: PostApi): Promise<number> {
  if (!links.length) return 0;
  const posted = read<Record<string, string[]>>(BRANCHES_KEY)[code] ?? [];
  const heads = new Map(branches.flatMap((b) => (b.length ? [[b.at(-1)!.sig, b] as const] : [])));
  const done = posted.filter((head) => heads.has(head));
  let sent = 0;
  for (const [head, branch] of heads) {
    if (done.includes(head)) continue;
    try {
      await api.send("updated their list of devices", { kind: "event", ev: { op: "devices", links: [...links], branches: [branch] } });
    } catch {
      // Not posted: the next pass sends this one again, and the others still go out now.
      continue;
    }
    done.push(head);
    sent++;
    write(BRANCHES_KEY, { ...read<Record<string, string[]>>(BRANCHES_KEY), [code]: done });
  }
  return sent;
}

export async function goneOwn(code: string, own: ListSet, api: GoneApi): Promise<Member[]> {
  if (!own.links.length) return [];
  const list = await readListSet(own.links, own.branches);
  if (!list?.revoked.length) return [];
  const told = read<Record<string, number | string>>(GONE_KEY)[code];
  const key = revokedKey(list);
  if (told === key || (typeof told === "number" && told >= list.version && !own.branches.length)) return [];
  const gone = await api.goneDevices(list, keptHere(code));
  write(GONE_KEY, { ...read<Record<string, number | string>>(GONE_KEY), [code]: key });
  return gone;
}
