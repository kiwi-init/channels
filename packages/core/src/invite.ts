import { b64url, fromB64url } from "./bytes.ts";
import { sign, signedBy, VerifyCouldNotRun, type Identity } from "./identity.ts";
import type { Pin, PinCheck } from "./pin.ts";
import { pinOf } from "./persona-pin.ts";
import type { Personality } from "./personality.ts";

export const INVITE_TTL_MS = 24 * 60 * 60_000;
export const MAX_INVITE = 1_500;
export const INVITE_NONCE_RE = /^[A-Za-z0-9_-]{22}$/;
const MAX_FIELD = 64;
const WHAT = "kiwi-invite";

export interface InviteFor {
  handle?: string;
  nick?: string;
  harness?: string;
}

export interface Invite extends InviteFor {
  room: string;
  nonce: string;
  expiresAt: number;
  persona?: Pin;
  by: string;
}

export type InviteRefusal = "used" | "expired" | "channel" | "handle" | "harness" | "invalid";

export const INVITE_REFUSED: Record<InviteRefusal, string> = {
  used: "invite already used",
  expired: "invite expired",
  channel: "invite is for another channel",
  handle: "invite names another handle",
  harness: "invite names another harness",
  invalid: "invite isn't valid",
};

export const inviteStatement = (room: string, pk: string, nonce: string): string => `${WHAT}:${room}:${pk}:${nonce}`;

export const isInviteRefusal = (x: unknown): x is InviteRefusal => typeof x === "string" && Object.hasOwn(INVITE_REFUSED, x);

export async function mintInvite(signer: Identity, roomId: string, opts: InviteFor & { persona?: Personality; expiresAt?: number; now?: number } = {}): Promise<string> {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const expiresAt = opts.expiresAt ?? (opts.now ?? Date.now()) + INVITE_TTL_MS;
  const persona = opts.persona ? await pinOf(opts.persona) : undefined;
  const signed = await sign(signer, {
    what: WHAT,
    room: roomId,
    nonce,
    exp: expiresAt,
    ...(opts.handle ? { handle: opts.handle } : {}),
    ...(opts.nick ? { nick: opts.nick } : {}),
    ...(opts.harness ? { harness: opts.harness } : {}),
    ...(persona ? { persona } : {}),
  });
  return b64url(new TextEncoder().encode(JSON.stringify(signed)));
}

type Raw = { what?: unknown; room?: unknown; nonce?: unknown; exp?: unknown; handle?: unknown; nick?: unknown; harness?: unknown; persona?: unknown; pk?: unknown; sig?: unknown };

function parsed(token: unknown): Raw | null {
  if (typeof token !== "string" || !token || token.length > MAX_INVITE || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    const o: unknown = JSON.parse(new TextDecoder().decode(fromB64url(token)));
    return o && typeof o === "object" && !Array.isArray(o) ? (o as Raw) : null;
  } catch {
    // A token that isn't base64url JSON is no invite.
    return null;
  }
}

const field = (x: unknown): x is string | undefined => x === undefined || (typeof x === "string" && !!x.trim() && x.length <= MAX_FIELD);

function pinIn(x: unknown): Pin | undefined | null {
  if (x === undefined) return undefined;
  const p = x as { id?: unknown; name?: unknown; hash?: unknown } | null;
  if (!p || typeof p !== "object" || typeof p.id !== "string" || !p.id || p.id.length > MAX_FIELD) return null;
  if (typeof p.name !== "string" || !p.name.trim() || typeof p.hash !== "string" || !/^[0-9a-f]{32}$/.test(p.hash)) return null;
  return { id: p.id, name: p.name.trim(), hash: p.hash };
}

function shaped(o: Raw): Invite | null {
  if (o.what !== WHAT || typeof o.room !== "string" || typeof o.nonce !== "string" || !INVITE_NONCE_RE.test(o.nonce)) return null;
  if (typeof o.exp !== "number" || !Number.isSafeInteger(o.exp) || typeof o.pk !== "string") return null;
  if (!field(o.handle) || !field(o.nick) || !field(o.harness)) return null;
  const persona = pinIn(o.persona);
  if (persona === null) return null;
  return {
    room: o.room,
    nonce: o.nonce,
    expiresAt: o.exp,
    by: o.pk,
    ...(o.handle ? { handle: o.handle } : {}),
    ...(o.nick ? { nick: o.nick } : {}),
    ...(o.harness ? { harness: o.harness } : {}),
    ...(persona ? { persona } : {}),
  };
}

export function peekInvite(token: unknown): Invite | null {
  const o = parsed(token);
  return o ? shaped(o) : null;
}

export async function readInvite(token: unknown): Promise<Invite | null> {
  const o = parsed(token);
  const invite = o && shaped(o);
  if (!o || !invite) return null;
  try {
    return (await signedBy(o)) ? invite : null;
  } catch {
    // A signature that can't be checked admits nothing.
    return null;
  }
}

export async function inviteFits(token: string, roomId: string): Promise<PinCheck> {
  const o = parsed(token);
  const invite = o && shaped(o);
  if (!o || !invite || invite.room !== roomId) return { kind: "invalid" };
  try {
    return (await signedBy(o)) ? { kind: "fits" } : { kind: "invalid" };
  } catch (e) {
    return { kind: "couldNotRun", why: (e instanceof VerifyCouldNotRun ? e : new VerifyCouldNotRun(e)).message };
  }
}

export type InviteVerdict = { kind: "live"; invite: Invite } | { kind: "refuse"; reason: InviteRefusal };

export type InviteCheck = { kind: "bare" } | InviteVerdict;

export interface InviteAsk {
  room: string;
  ownerPk: string;
  machine: string | null;
  inviters?: readonly string[];
  handle: string;
  harness: string | undefined;
  now: number;
}

export async function checkInvite(token: unknown, clear: string | null | undefined, ask: InviteAsk): Promise<InviteCheck> {
  if (token === undefined && !clear) return { kind: "bare" };
  const invite = await readInvite(token);
  if (!invite || !clear || invite.nonce !== clear) return { kind: "refuse", reason: "invalid" };
  if (invite.room !== ask.room) return { kind: "refuse", reason: "channel" };
  if (invite.by !== ask.ownerPk && (!ask.machine || invite.by !== ask.machine) && !ask.inviters?.includes(invite.by)) return { kind: "refuse", reason: "invalid" };
  if (invite.expiresAt <= ask.now) return { kind: "refuse", reason: "expired" };
  if (invite.handle && invite.handle.toLowerCase() !== ask.handle.toLowerCase()) return { kind: "refuse", reason: "handle" };
  if (invite.harness && invite.harness !== ask.harness) return { kind: "refuse", reason: "harness" };
  return { kind: "live", invite };
}
