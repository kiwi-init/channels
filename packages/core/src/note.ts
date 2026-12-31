import { openWith, sealWith } from "./crypto.ts";
import { b64url } from "./bytes.ts";
import { sign, verify, type Identity } from "./identity.ts";

export const NOTE_MAX_BYTES = 64 * 1024;
export const NOTES_PER_KEY = 4;
export const NOTE_IDLE_MS = 90 * 86_400_000;
const MAX_PLACES = 2_000;
const MAX_KEY = 200;
const MARKS_BYTES = 48_000;
const MARK_DIGITS = 16;
const KEPT_FIRST = [/^(floor|main)$/, /^room:/, /^(?!dm:|shown:)/];
const PER_MESSAGE = [
  ["shown:", 2 ** 22],
  ["follow:", 2],
] as const;

export type Marks = Readonly<Record<string, number>>;

const enc = new TextEncoder();
const ad = (roomId: string, id: string) => `kiwi-note\n${roomId}\n${id}`;

export async function noteId(roomId: string, key: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`kiwi-note-id\n${roomId}\n${key}`))));
}

export function mergeMarks(a: Marks, b: Marks): Marks {
  const out: Record<string, number> = { ...a };
  for (const [k, v] of Object.entries(b)) if (!(k in out) || (out[k] ?? 0) < v) out[k] = v;
  return out;
}

const rankOf = (key: string): number => {
  const at = KEPT_FIRST.findIndex((kind) => kind.test(key));
  return at < 0 ? KEPT_FIRST.length : at;
};
const messageOf = (key: string, mark: number): number => Math.floor(mark / (PER_MESSAGE.find(([kind]) => key.startsWith(kind))?.[1] ?? 1));

export function noteMarks(all: Marks): Marks {
  const newestFirst = Object.entries(all)
    .filter(([key]) => key.length <= MAX_KEY)
    .map(([key, mark]) => ({ key, mark, rank: rankOf(key), message: messageOf(key, mark) }))
    .sort((a, b) => a.rank - b.rank || b.message - a.message || b.mark - a.mark || (a.key < b.key ? -1 : 1));
  const out: Record<string, number> = {};
  let places = 0;
  let bytes = 0;
  for (const { key, mark } of newestFirst) {
    const size = enc.encode(JSON.stringify(key)).length + 2 + MARK_DIGITS;
    if (places === MAX_PLACES) break;
    if (bytes + size > MARKS_BYTES) continue;
    out[key] = mark;
    places++;
    bytes += size;
  }
  return out;
}

export function sameMarks(a: Marks, b: Marks): boolean {
  const entries = Object.entries(a);
  return entries.length === Object.keys(b).length && entries.every(([k, v]) => b[k] === v);
}

const cleanMarks = (x: unknown): Marks | null => {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
    if (!Number.isSafeInteger(v) || (v as number) < 0) return null;
    out[k] = v as number;
  }
  return out;
};

export async function sealNote(key: string, roomId: string, id: string, writer: Identity, marks: Marks): Promise<string> {
  const signed = await sign(writer, { marks, at: Date.now() });
  return sealWith(key, JSON.stringify(signed), ad(roomId, id));
}

export async function openNote(key: string, roomId: string, id: string, box: string): Promise<{ marks: Marks; pk: string } | null> {
  const text = await openWith(key, box, ad(roomId, id));
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A box that opens but isn't JSON is someone else's garbage: read it as no note.
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const p = parsed as { marks?: unknown; pk?: unknown };
  const marks = cleanMarks(p.marks);
  if (!marks || typeof p.pk !== "string" || !(await verify(parsed))) return null;
  return { marks, pk: p.pk };
}
