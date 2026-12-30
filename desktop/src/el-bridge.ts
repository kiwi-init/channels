import type { StoreSnapshot } from "./bridge.ts";
import { carriedOf, type Carried } from "./old-page-carry.ts";

export const BOOT = "kiwi:boot";
export const CALL = "kiwi:call";
export const KEYS = "kiwi:keys";
export const PUSH = "kiwi:push";
export const KEYS_PUSH = "kiwi:keys-push";
export const DROPPED = "kiwi:dropped";
export const CARRIED = "kiwi:carried";
export const LANGUAGE = "kiwi:language";

export interface Boot {
  snapshot: StoreSnapshot;
  session: string;
  carried: Carried | null;
}

export type Answered<V> = { ok: true; value: V } | { ok: false; message: string };

const SESSION = /^[A-Za-z0-9-]{16,64}$/;

export function bootOf(v: unknown): Boot | null {
  if (!v || typeof v !== "object") return null;
  const { snapshot, session, carried } = v as { snapshot?: unknown; session?: unknown; carried?: unknown };
  if (!snapshot || typeof snapshot !== "object" || typeof session !== "string" || !SESSION.test(session)) return null;
  return { snapshot: snapshot as StoreSnapshot, session, carried: carriedOf(carried) };
}

export function answered<V>(v: unknown): V {
  if (!v || typeof v !== "object") throw new Error("the app answered with nothing");
  const a = v as { ok?: unknown; value?: unknown; message?: unknown };
  if (a.ok === true) return a.value as V;
  throw new Error(typeof a.message === "string" ? a.message : "the app's call failed");
}

export async function answering<V>(run: () => V | Promise<V>): Promise<Answered<V>> {
  try {
    return { ok: true, value: await run() };
  } catch (e) {
    // The page gets the message only: Electron would wrap a thrown error in its own text, and a stack isn't the page's to read.
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export interface FrameLike {
  readonly url: string;
  readonly parent: unknown;
}

export const fromOurPage = (frame: FrameLike | null | undefined, isPage: (url: string) => boolean): boolean => !!frame && frame.parent === null && isPage(frame.url);

export const droppedPaths = (v: unknown, max: number): string[] => (Array.isArray(v) ? v.filter((p): p is string => typeof p === "string" && p.length > 0 && p.length < 4096).slice(0, max) : []);
