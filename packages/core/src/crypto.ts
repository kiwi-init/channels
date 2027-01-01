// Encryption for membership channels.
//
// A channel has a random 256-bit key per epoch. Members never derive it from
// anything shared: the owner wraps each epoch key to each member's X25519 key
// when approving them, and wraps a fresh key to everyone left whenever a
// member leaves or is removed. The relay stores only those sealed boxes.

import { b64url, bytesOf, fromB64url, hex } from "./bytes.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** What a member holds to read and write a channel. */
export interface ChannelAccess {
  roomId: string;
  ownerPk: string;
  ownerXpk: string;
  /** Current key epoch. */
  epoch: number;
  /** Channel key per epoch (base64url), so history stays readable after rotations. */
  keys: Record<string, string>;
  /** The owner signed that every key it wraps carries its signature: accept no other. */
  signedKeys?: boolean;
  /**
   * This client has seen a title the owner signed for this room. Older rooms
   * (created before titles were signed) then refuse an unsigned title, so a
   * relay can't swap the signed one back for a member-sealed `{ name }`.
   */
  signedTitle?: boolean;
  seenTitleAt?: number;
  seenSettingsAt?: number;
  seenIconAt?: number;
}

const SEEN_MARKS = ["seenTitleAt", "seenSettingsAt", "seenIconAt"] as const;
export type SeenMark = (typeof SEEN_MARKS)[number];
export type Seen = Pick<ChannelAccess, SeenMark>;

export function seenAt(at: unknown): number {
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at : 0;
}

export function keepSeen(held: Seen, fetched: Seen): Seen {
  const out: Seen = {};
  for (const mark of SEEN_MARKS) {
    const at = Math.max(seenAt(held[mark]), seenAt(fetched[mark]));
    if (at) out[mark] = at;
  }
  return out;
}

const aesKeys = new Map<string, Promise<CryptoKey>>();
function aesKey(key: string): Promise<CryptoKey> {
  let k = aesKeys.get(key);
  if (!k) aesKeys.set(key, (k = crypto.subtle.importKey("raw", fromB64url(key), "AES-GCM", false, ["encrypt", "decrypt"])));
  return k;
}

const PACKED = 0x00;
export const PACK_FROM = 512;
export const MAX_UNPACKED = 4 * 1024 * 1024;

function concat(parts: Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

async function deflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}

async function inflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concat(parts, size);
    size += value.byteLength;
    if (size > MAX_UNPACKED) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
}

async function pack(plain: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (plain.byteLength < PACK_FROM || plain.byteLength > MAX_UNPACKED) return plain;
  const packed = await deflate(plain);
  if (packed.byteLength + 1 >= plain.byteLength) return plain;
  return concat([Uint8Array.of(PACKED), packed], packed.byteLength + 1);
}

export async function seal(key: string, roomId: string, payload: object, opts: { pack?: boolean } = {}): Promise<{ iv: string; ct: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = enc.encode(JSON.stringify(payload));
  const ct = await crypto.subtle.encrypt(
    // Binding the room id stops a relay from replaying ciphertext across channels.
    { name: "AES-GCM", iv, additionalData: enc.encode(roomId) },
    await aesKey(key),
    opts.pack ? await pack(new Uint8Array(plain)) : plain,
  );
  return { iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

export const MAX_DEPTH = 127;

const MAYBE_TOO_LARGE = /\d[eE]\+?\d{3}|(?:^|\D)\d{200}/;

function numberEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && "0123456789.eE+-".includes(text.charAt(end))) end++;
  return end;
}

function tooMuch(text: string, levels: number): boolean {
  const large = MAYBE_TOO_LARGE.test(text);
  if (!large && text.length < 2 * levels) return false;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (quoted) {
      if (c === 92) i++;
      else if (c === 34) quoted = false;
    } else if (c === 34) quoted = true;
    else if (c === 91 || c === 123) {
      if (++depth > levels) return true;
    } else if (c === 93 || c === 125) depth--;
    else if (large && c >= 48 && c <= 57) {
      const end = numberEnd(text, i);
      if (Number(text.slice(i, end)) === Infinity) return true;
      i = end - 1;
    }
  }
  return false;
}

function readSent(bytes: Uint8Array, levels: number): { payload: unknown } | null {
  const text = dec.decode(bytes);
  const refused = tooMuch(text, levels);
  try {
    const payload: unknown = JSON.parse(text);
    return { payload: refused ? null : payload };
  } catch (err) {
    // Text that is no JSON was never a message, but one that is only too deep for this parser is a refused one.
    return refused && err instanceof RangeError ? { payload: null } : null;
  }
}

/** Decrypt an envelope to its JSON payload, or null if it isn't valid for this channel. */
export async function open(key: string, roomId: string, iv: string, ct: string, levels = MAX_DEPTH): Promise<unknown> {
  return (await openSent(key, roomId, iv, ct, levels))?.payload ?? null;
}

export async function openSent(key: string, roomId: string, iv: string, ct: string, levels = MAX_DEPTH): Promise<{ payload: unknown } | null> {
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv), additionalData: enc.encode(roomId) }, await aesKey(key), fromB64url(ct));
    const bytes = new Uint8Array(pt);
    if (bytes[0] !== PACKED) return readSent(bytes, levels);
    const plain = await inflate(bytes.subarray(1));
    return plain && readSent(plain, levels);
  } catch {
    return null;
  }
}

export async function slotId(key: string, roomId: string, name: string): Promise<string> {
  const hk = await crypto.subtle.importKey("raw", fromB64url(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", hk, enc.encode(`kiwi-slot:${roomId}:${name}`))));
}

export function newRoomId(): string {
  return hex(crypto.getRandomValues(new Uint8Array(16)));
}

export function newChannelKey(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

const X25519 = { name: "X25519" } as const;

type PairAlgorithm = { name: "Ed25519" } | { name: "X25519" };
type PairUsage = "sign" | "verify" | "deriveBits";
type Generate = (alg: PairAlgorithm, usages: PairUsage[]) => Promise<CryptoKeyPair>;

const generate: Generate = async (alg, usages) => (await crypto.subtle.generateKey(alg, true, usages)) as unknown as CryptoKeyPair;

export async function freshKeyPair(alg: PairAlgorithm, usages: PairUsage[], make: Generate = generate): Promise<CryptoKeyPair> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await make(alg, usages);
    } catch (e) {
      if (attempt >= 5 || !(e instanceof DOMException) || e.name !== "OperationError") throw e;
    }
  }
}

async function wrapKey(shared: ArrayBuffer, info: string): Promise<CryptoKey> {
  const hk = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) }, hk, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Encrypt `data` so only the holder of the X25519 secret for `xpk` can read it. */
export async function sealTo(xpk: string, data: string, info = "mc/box"): Promise<string> {
  const eph = await freshKeyPair(X25519, ["deriveBits"]);
  const pub = await crypto.subtle.importKey("raw", fromB64url(xpk), X25519, false, []);
  const algorithm = { name: "X25519", public: pub };
  const shared = await crypto.subtle.deriveBits(algorithm, eph.privateKey, 256);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const epk = new Uint8Array((await crypto.subtle.exportKey("raw", eph.publicKey)) as ArrayBuffer);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: epk }, await wrapKey(shared, info), enc.encode(data));
  return [b64url(epk), b64url(iv), b64url(new Uint8Array(ct))].join(".");
}

/** Open a `sealTo` box with our X25519 secret (PKCS#8, base64url), or null. */
export async function openFrom(xsk: string, box: string, info = "mc/box"): Promise<string | null> {
  try {
    const [epk, iv, ct] = box.split(".");
    const priv = await crypto.subtle.importKey("pkcs8", fromB64url(xsk), X25519, false, ["deriveBits"]);
    const pub = await crypto.subtle.importKey("raw", fromB64url(epk!), X25519, false, []);
    const algorithm = { name: "X25519", public: pub };
    const shared = await crypto.subtle.deriveBits(algorithm, priv, 256);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv!), additionalData: fromB64url(epk!) }, await wrapKey(shared, info), fromB64url(ct!));
    return dec.decode(pt);
  } catch {
    return null;
  }
}

export async function sealBytes(key: string, data: Uint8Array<ArrayBuffer>, ad: string): Promise<{ iv: string; ct: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(ad) }, await aesKey(key), data);
  return { iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

export async function openBytes(key: string, iv: string, ct: string, ad: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv), additionalData: enc.encode(ad) }, await aesKey(key), fromB64url(ct)));
  } catch {
    return null;
  }
}

/** Seal/open with a raw channel key (for member records), independent of room-bound AD. */
export async function sealWith(key: string, data: string, ad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(ad) }, await aesKey(key), enc.encode(data));
  return `${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

export async function openWith(key: string, box: string, ad: string): Promise<string | null> {
  try {
    const [iv, ct] = box.split(".");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv!), additionalData: enc.encode(ad) }, await aesKey(key), fromB64url(ct!));
    return dec.decode(pt);
  } catch {
    return null;
  }
}

export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  return bytesOf(atob(s));
}

export async function blobId(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

const BLOB_AD = enc.encode("kiwi-image");

export async function sealBlob(raw: Uint8Array<ArrayBuffer>): Promise<{ id: string; key: string; blob: Uint8Array<ArrayBuffer> }> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: BLOB_AD }, k, raw));
  const blob = new Uint8Array(iv.length + ct.length);
  blob.set(iv);
  blob.set(ct, iv.length);
  return { id: await blobId(blob), key: b64url(key), blob };
}

export async function openBlob(ref: { id: string; key: string }, blob: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    if (blob.length < 28 || (await blobId(blob)) !== ref.id) return null;
    const k = await crypto.subtle.importKey("raw", fromB64url(ref.key), "AES-GCM", false, ["decrypt"]);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.subarray(0, 12), additionalData: BLOB_AD }, k, blob.subarray(12)));
  } catch {
    return null;
  }
}
