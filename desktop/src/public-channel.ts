import type { ChannelAccess } from "@kiwi/core/crypto.ts";
import { decodeJoinCode } from "@kiwi/core/join-code.ts";
import type { ChannelIdentityView, ChannelView, PublicAccess } from "./bridge.ts";

const str = (v: unknown): v is string => typeof v === "string";

export function publicAccess(a: unknown): PublicAccess | undefined {
  if (!a || typeof a !== "object") return undefined;
  const x = a as Partial<ChannelAccess>;
  if (!str(x.roomId) || !str(x.ownerPk) || !str(x.ownerXpk) || typeof x.epoch !== "number") return undefined;
  return { roomId: x.roomId, ownerPk: x.ownerPk, ownerXpk: x.ownerXpk, epoch: x.epoch, ...(x.signedKeys ? { signedKeys: true } : {}), ...(x.signedTitle ? { signedTitle: true } : {}) };
}

export function publicChannel(c: ChannelIdentityView): ChannelView {
  const access = publicAccess(c.access);
  return {
    label: c.label,
    pk: c.pk,
    ...(c.xpk !== undefined ? { xpk: c.xpk } : {}),
    ...(c.roomId !== undefined ? { roomId: c.roomId } : {}),
    ...(c.code !== undefined ? { code: c.code } : {}),
    ...(c.idName !== undefined ? { idName: c.idName } : {}),
    ...(c.name !== undefined ? { name: c.name } : {}),
    ...(access ? { access } : {}),
    ...(c.at !== undefined ? { at: c.at } : {}),
    ...(c.requestId !== undefined ? { requestId: c.requestId } : {}),
    ...(c.relay !== undefined ? { relay: c.relay } : {}),
    ...(c.unmade && !access ? { unmade: true } : {}),
    ...(c.unanswered && !access ? { unanswered: true } : {}),
    ...(c.closing ? { closing: true } : {}),
  };
}

export function wellFormedEntry(v: unknown): v is ChannelIdentityView {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  if (!str(c.label) || !str(c.pk) || !str(c.sk) || !str(c.code)) return false;
  for (const k of ["xpk", "xsk", "roomId", "idName", "name", "requestId"]) if (c[k] !== undefined && !str(c[k])) return false;
  if (c.at !== undefined && typeof c.at !== "number") return false;
  if (c.access !== undefined) {
    if (!publicAccess(c.access)) return false;
    const keys = (c.access as { keys?: unknown }).keys;
    if (!keys || typeof keys !== "object" || Object.values(keys).some((k) => !str(k))) return false;
  } else if (!str(c.requestId)) return false;
  return true;
}

function fitsItsRoom(c: ChannelIdentityView): boolean {
  const room = publicAccess(c.access)?.roomId;
  if (c.code === undefined || (c.roomId !== undefined && c.roomId !== room)) return false;
  try {
    return decodeJoinCode(c.code).roomId === room;
  } catch {
    // Not a code this app can read: the entry stays where it is, unused.
    return false;
  }
}

export const asideEntries = (kept: unknown): unknown[] => (Array.isArray(kept) ? kept : kept === undefined || kept === null ? [] : [kept]);

export const asideSeats = (kept: unknown): ChannelIdentityView[] =>
  asideEntries(kept).filter((v): v is ChannelIdentityView => wellFormedEntry(v) && fitsItsRoom(v) && (v.relay === undefined || str(v.relay)));
