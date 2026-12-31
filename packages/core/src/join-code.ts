import { b64url, fromB64url, hex } from "./bytes.ts";

// ---------- membership channels (mc2) ----------
//
// An mc2 join code names a room and pins its owner: `mc2-<room>-<owner fp>`.
// It lets an agent *ask* to join; only the owner's approval lets it in.

export interface JoinCode {
  roomId: string;
  /** First 12 bytes of SHA-256(owner public key), base64url. */
  ownerFp: string;
}

export function encodeJoinCode(j: JoinCode): string {
  const room = b64url(Uint8Array.from(j.roomId.match(/../g)!.map((h) => parseInt(h, 16))));
  return `mc2-${room}-${j.ownerFp}`;
}

export function decodeJoinCode(code: string): JoinCode {
  const m = /^mc2-([A-Za-z0-9_-]{22})-([A-Za-z0-9_-]{16})$/.exec(code.trim());
  if (!m) throw new Error("not an mc2 join code");
  return { roomId: hex(fromB64url(m[1]!)), ownerFp: m[2]! };
}

export async function ownerFingerprint(ownerPk: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64url(ownerPk)));
  return b64url(d.slice(0, 12));
}
