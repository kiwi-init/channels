import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import type { PublicAccess } from "../../../desktop/src/bridge.ts";
import { ops } from "./channel-ops.ts";
import { forgetHistory } from "./history.ts";
import { migrateLegacy } from "./legacy-seats.ts";
import { migrateChannels, saveChannels, secrets, type ChannelView } from "@kiwi/secrets/secrets.ts";
import { dropWrite } from "./write-behind.ts";

export const CHANGED = "mc:channels";
export function changed(): void {
  window.dispatchEvent(new Event(CHANGED));
}

export function isJoinCode(code: string): boolean {
  try {
    decodeJoinCode(code);
    return true;
  } catch {
    return false;
  }
}

export interface StoredMember {
  code: string;
  identity: { name: string; pk: string };
  access: PublicAccess;
  at: number;
  name?: string;
  relay?: string;
}

export interface PendingJoin {
  code: string;
  identity: { name: string; pk: string };
  requestId: string;
}

const MEMBER_KEY = (code: string) => `mc.member.${code}`;
const PENDING_KEY = (code: string) => `mc.pending.${code}`;
export const RECENT_KEY = (code: string) => `mc.recent.${code}`;

export function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

export const asMember = (e: ChannelView): StoredMember | null =>
  e.code && e.access
    ? { code: e.code, identity: { name: e.idName ?? e.label, pk: e.pk }, access: e.access, at: e.at ?? 0, ...(e.name ? { name: e.name } : {}), ...(e.relay ? { relay: e.relay } : {}) }
    : null;
export const asPending = (e: ChannelView): PendingJoin | null =>
  e.code && !e.access && e.requestId ? { code: e.code, identity: { name: e.idName ?? e.label, pk: e.pk }, requestId: e.requestId } : null;
const entries = (): ChannelView[] => secrets().channels;

export async function migrateChannelsToStore(): Promise<number> {
  const n = await migrateLegacy(localStorage, migrateChannels);
  if (n) changed();
  return n;
}

export function loadMember(code: string): StoredMember | null {
  const e = entries().find((x) => x.code === code && x.access);
  return e ? asMember(e) : null;
}

export function renameChannel(code: string, name: string): Promise<void> {
  const done = saveChannels(entries().map((e) => (e.code === code && e.access ? { ...e, label: name, name } : e)));
  changed();
  return done;
}

export function loadPending(code: string): PendingJoin | null {
  const e = entries().find((x) => x.code === code && !x.access);
  return e ? asPending(e) : null;
}

export async function forgetPending(code: string): Promise<void> {
  if (loadMember(code)) return;
  await ops().forget(code);
  changed();
}

export async function deleteUnmade(code: string): Promise<void> {
  await ops().deleteUnmade(code);
  changed();
}

export async function finishCreating(): Promise<void> {
  await ops().finishCreating();
  changed();
}

export function pendingChannels(): PendingJoin[] {
  return entries().flatMap((e) => asPending(e) ?? []);
}

export function allMembers(): StoredMember[] {
  return entries().flatMap((e) => asMember(e) ?? []);
}

export const canSetAside = (): boolean => secrets().aside !== undefined;

export function keptWhenLost(code: string, why: "closed" | "removed"): boolean {
  const c = entries().find((x) => x.code === code && x.access);
  return !!c && c.access?.ownerPk === c.pk && !(c.closing && why === "closed");
}

export const isAside = (code: string): boolean => !!secrets().aside?.some((c) => c.code === code);

export const seatsIn = (code: string): string[] => [...entries().filter((x) => x.access), ...(secrets().aside ?? [])].flatMap((c) => (c.code === code ? [c.pk] : []));

const membersOf = (room: string): ChannelView[] => [...entries(), ...(secrets().aside ?? [])].filter((c) => c.access?.roomId === room);

export const seatsOf = (room: string): string[] => membersOf(room).map((c) => c.pk);

export const firstSeatOf = (room: string): string | undefined => membersOf(room).toSorted((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.pk < b.pk ? -1 : 1))[0]?.pk;

export async function setAside(code: string): Promise<boolean> {
  const done = await ops().setAside(code);
  if (done) changed();
  return done;
}

export async function bringBack(code: string): Promise<void> {
  await ops().bringBack(code);
  changed();
}

const forgetters = new Set<(member: StoredMember) => Promise<void>>();
export const whenForgotten = (forget: (member: StoredMember) => Promise<void>): void => void forgetters.add(forget);

const sweepers = new Set<(member: StoredMember) => void>();
export const whenOut = (sweep: (member: StoredMember) => void): void => void sweepers.add(sweep);

export async function forgetChannel(code: string): Promise<void> {
  const member = loadMember(code);
  const forgetting = member ? [...forgetters].map((forget) => forget(member)) : [];
  if (member) {
    void forgetHistory(member.access.roomId, member.identity.pk).catch(() => {});
  }
  localStorage.removeItem(MEMBER_KEY(code));
  localStorage.removeItem(PENDING_KEY(code));
  dropWrite(RECENT_KEY(code));
  localStorage.removeItem(RECENT_KEY(code));
  changed();
  await Promise.all(forgetting);
  await ops().forget(code);
  changed();
  if (member) for (const sweep of sweepers) sweep(member);
}
