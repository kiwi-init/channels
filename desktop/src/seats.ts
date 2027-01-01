import { keepSeen, type ChannelAccess, type Seen } from "@kiwi/core/crypto.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import { omit } from "@kiwi/core/omit.ts";
import type { ChannelIdentityView } from "./bridge.ts";
import { asideEntries, asideSeats, publicAccess, wellFormedEntry } from "./public-channel.ts";

export { publicChannel } from "./public-channel.ts";

const str = (v: unknown): v is string => typeof v === "string";

export function movedRelay(stored: ChannelIdentityView[], from: string, to: string): ChannelIdentityView[] {
  return stored.map((c) => {
    const home = c.relay ?? from;
    if (home !== to) return { ...c, relay: home };
    const { relay, ...here } = c;
    return relay === undefined ? c : here;
  });
}

export function channelAccess(c: ChannelIdentityView): ChannelAccess | null {
  const pub = publicAccess(c.access);
  const keys = c.access && typeof c.access === "object" ? (c.access as { keys?: unknown }).keys : undefined;
  if (!pub || !keys || typeof keys !== "object") return null;
  return { ...pub, keys: Object.fromEntries(Object.entries(keys).filter((e): e is [string, string] => str(e[1]))), ...keepSeen({}, c.access as Seen) };
}

function epochKeys(access: unknown): Map<string, string> {
  const keys = access && typeof access === "object" ? (access as { keys?: unknown }).keys : undefined;
  if (!keys || typeof keys !== "object") return new Map();
  return new Map(Object.entries(keys).filter((e): e is [string, string] => str(e[1])));
}

const seatOf = (c: { roomId?: string; pk: string }): string => `${c.roomId ?? ""}/${c.pk}`;

export function mergeChannels(stored: ChannelIdentityView[], next: ChannelIdentityView[]): ChannelIdentityView[] {
  const before = new Map(stored.map((c) => [seatOf(c), c]));
  for (const c of next) {
    const old = before.get(seatOf(c));
    if (!old) continue;
    const changed = c.sk !== old.sk || (old.xsk !== undefined && c.xsk !== old.xsk);
    const now = epochKeys(c.access);
    const lost = [...epochKeys(old.access)].some(([e, k]) => now.get(e) !== k);
    if (changed || lost) throw new Error(`the keys of a saved channel can't change (${c.label})`);
  }
  return next;
}

export function mergePublicChannels(stored: ChannelIdentityView[], next: unknown): ChannelIdentityView[] {
  if (!Array.isArray(next)) throw new Error("bad channel list");
  const known = new Set(stored.map(seatOf));
  const names = new Map<string, Partial<Pick<ChannelIdentityView, "label" | "name">>>();
  for (const v of next) {
    if (!v || typeof v !== "object") throw new Error("bad channel list");
    const c = v as Record<string, unknown>;
    const access = c.access;
    if ("sk" in c || "xsk" in c || (access && typeof access === "object" && "keys" in access)) throw new Error("the window can't save channel keys");
    if (!str(c.pk)) throw new Error("bad channel list");
    const seat = `${str(c.roomId) ? c.roomId : ""}/${c.pk}`;
    if (names.has(seat)) throw new Error("bad channel list");
    if (!known.has(seat)) continue;
    names.set(seat, { ...(str(c.label) ? { label: c.label.slice(0, 200) } : {}), ...(str(c.name) ? { name: c.name.slice(0, 200) } : {}) });
  }
  return stored.map((c) => {
    const n = names.get(seatOf(c));
    return n ? { ...c, ...n } : c;
  });
}

function keepChannel(old: ChannelIdentityView, next: ChannelIdentityView): void {
  const a = publicAccess(old.access);
  if (!a) return;
  const b = publicAccess(next.access);
  if (!b || b.roomId !== a.roomId || b.ownerPk !== a.ownerPk || b.ownerXpk !== a.ownerXpk || b.epoch < a.epoch || (old.roomId !== undefined && next.roomId !== old.roomId))
    throw new Error(`a saved channel can't change its room, owner or epoch (${old.label})`);
}

export const REQUEST_GONE = "this join request was cancelled or replaced";
export const STILL_MAKING = "you made this channel in this app and it isn't finished yet, so its key stays: you can't ask to join it";

export const isMaking = (c: ChannelIdentityView): boolean => !!c.creating && !c.access;

export type Settled =
  | { kind: "made"; pk: string; relay: string; access: ChannelAccess }
  | { kind: "unmade"; pk: string; relay: string }
  | { kind: "unanswered"; pk: string; relay: string }
  | { kind: "drop" };

export function settleSeat(stored: ChannelIdentityView[], code: string, how: Settled, relay: string): ChannelIdentityView[] | null {
  const seat = stored.find((c) => c.code === code && isMaking(c));
  if (!seat) return null;
  if (how.kind === "drop") return seat.unmade ? stored.filter((c) => c !== seat) : null;
  if (seat.pk !== how.pk || (seat.relay ?? relay) !== how.relay) return null;
  if (how.kind === "unanswered") return seat.unmade ? null : stored.map((c) => (c === seat ? { ...seat, unanswered: true } : c));
  if (how.kind === "unmade") return stored.map((c) => (c === seat ? { ...omit(seat, "unanswered"), unmade: true } : c));
  return acceptSeat(stored, { ...omit(seat, "creating", "unmade", "unanswered"), access: how.access });
}

export function acceptSeat(stored: ChannelIdentityView[], entry: ChannelIdentityView, approvedRequest?: string): ChannelIdentityView[] {
  const code = entry.code;
  if (approvedRequest !== undefined && !stored.some((c) => c.code === code && c.pk === entry.pk && !c.access && (c.requestId ?? "") === approvedRequest)) throw new Error(REQUEST_GONE);
  const other = code ? stored.find((c) => c.code === code && c.access && c.pk !== entry.pk) : undefined;
  if (other) throw new Error(`this app is already in this channel as ${other.idName ?? other.label}`);
  const making = code ? stored.find((c) => c.code === code && isMaking(c)) : undefined;
  if (making && (making.pk !== entry.pk || (!entry.access && !entry.creating))) throw new Error(STILL_MAKING);
  const replaced = stored.filter((c) => c.pk === entry.pk && c.code === code);
  for (const same of replaced) {
    if (same.sk !== entry.sk || (same.xsk !== undefined && same.xsk !== entry.xsk)) throw new Error(`the keys of a saved channel can't change (${entry.label})`);
    const now = epochKeys(entry.access);
    if ([...epochKeys(same.access)].some(([e, k]) => now.get(e) !== k)) throw new Error(`the keys of a saved channel can't change (${entry.label})`);
    keepChannel(same, entry);
  }
  return [...stored.filter((c) => !replaced.includes(c) && !(code && c.code === code)), entry];
}

export function withAccess(stored: ChannelIdentityView[], code: string, pk: string, access: ChannelAccess): ChannelIdentityView[] {
  const seat = stored.find((c) => c.code === code && c.pk === pk && c.access);
  if (!seat) return stored;
  const next = { ...seat, access: { ...access, keys: { ...access.keys }, ...keepSeen(seat.access as Seen, access) } };
  mergeChannels([seat], [next]);
  keepChannel(seat, next);
  return stored.map((c) => (c === seat ? next : c));
}

export interface HeldSeats {
  channels: ChannelIdentityView[];
  aside: unknown;
}

export function putAside({ channels, aside }: HeldSeats, code: string, relay: string): HeldSeats {
  const seat = channels.find((c) => c.code === code && c.access);
  if (!seat) throw new Error("this app isn't in that channel");
  const before = asideSeats(aside).filter((c) => c.code === code);
  if (before.some((c) => c.pk !== seat.pk)) throw new Error("another key for this channel is already set aside in this app, so nothing was moved");
  const entry = { ...omit(seat, "closing"), relay: seat.relay ?? relay };
  acceptSeat(before, entry);
  const replaced = new Set<unknown>(before);
  return { channels: channels.filter((c) => c !== seat), aside: [...asideEntries(aside).filter((c) => !replaced.has(c)), entry] };
}

export function withClosing(stored: ChannelIdentityView[], code: string, on: boolean): ChannelIdentityView[] {
  return stored.map((c) => {
    if (c.code !== code || !c.access || !!c.closing === on) return c;
    const open = omit(c, "closing");
    return on ? { ...open, closing: true } : open;
  });
}

export function takeBack({ channels, aside }: HeldSeats, code: string, relay: string): HeldSeats {
  const seat = asideSeats(aside).find((c) => c.code === code);
  if (!seat) throw new Error("that channel isn't set aside in this app");
  const open = omit(seat, "closing");
  return { channels: acceptSeat(channels, seat.relay === relay ? omit(open, "relay") : open), aside: asideEntries(aside).filter((c) => c !== seat) };
}

function cleanEntry(e: ChannelIdentityView): ChannelIdentityView | null {
  let room: string;
  try {
    room = decodeJoinCode(e.code ?? "").roomId;
  } catch {
    return null;
  }
  const pub = publicAccess(e.access);
  if (pub && (pub.roomId !== room || (e.roomId !== undefined && e.roomId !== room))) return null;
  const keys = e.access ? epochKeys(e.access) : null;
  return {
    label: e.label.slice(0, 200),
    pk: e.pk,
    sk: e.sk,
    ...(e.xpk !== undefined ? { xpk: e.xpk } : {}),
    ...(e.xsk !== undefined ? { xsk: e.xsk } : {}),
    ...(pub ? { roomId: room } : {}),
    code: e.code,
    ...(e.idName !== undefined ? { idName: e.idName.slice(0, 200) } : {}),
    ...(e.name !== undefined ? { name: e.name.slice(0, 200) } : {}),
    ...(pub && keys ? { access: { ...pub, keys: Object.fromEntries(keys) } } : {}),
    ...(e.at !== undefined ? { at: e.at } : {}),
    ...(!pub && e.requestId !== undefined ? { requestId: e.requestId } : {}),
    imported: true,
  };
}

export function migrateEntries(stored: ChannelIdentityView[], entries: unknown): { channels: ChannelIdentityView[]; added: number } {
  if (!Array.isArray(entries)) return { channels: stored, added: 0 };
  const channels = [...stored];
  let added = 0;
  for (const raw of entries) {
    if (!wellFormedEntry(raw)) continue;
    const e = cleanEntry(raw);
    if (!e || channels.some((c) => c.code === e.code || c.pk === e.pk)) continue;
    channels.push(e);
    added++;
  }
  return { channels, added };
}

export const indexName = (roomId: string, pk: string): string => `${roomId}-${pk.replace(/[^A-Za-z0-9_-]/g, "")}.idx`;

export function indexNames({ channels, aside }: HeldSeats): string[] {
  return [...channels, ...asideEntries(aside)].flatMap((entry) => {
    const { pk, roomId, access } = (entry ?? {}) as { pk?: unknown; roomId?: unknown; access?: unknown };
    if (!str(pk)) return [];
    return [...new Set([roomId, publicAccess(access)?.roomId])].filter(str).map((room) => indexName(room, pk));
  });
}
