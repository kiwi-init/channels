import type { OldPrivate, OldPrivateCopy, OldPrivateGone } from "./bridge.ts";

const CLEANUPS = ["finished", "later", "cut-off"] as const;
const LAST_DATE = 8.64e15;

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isTime = (v: unknown): v is number | null => v === null || (typeof v === "number" && Math.abs(v) <= LAST_DATE);
const isName = (v: unknown): v is string | null => v === null || (typeof v === "string" && v !== "");

function readCopy(x: unknown): OldPrivateCopy | null {
  if (!x || typeof x !== "object") return null;
  const { channel, messages, whole, first, last } = x as Record<string, unknown>;
  if (!isCount(messages) || !(whole === null || (isCount(whole) && whole >= messages))) return null;
  return isName(channel) && isTime(first) && isTime(last) ? { channel, messages, whole, first, last } : null;
}

function answer(stdout: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    // kiwi doctor --json writes one JSON value; anything else is no answer.
    return null;
  }
}

export function readOldPrivate(stdout: string): OldPrivate | null {
  const said = answer(stdout);
  const cleanup = CLEANUPS.find((c) => c === said?.cleanup);
  if (!said || !cleanup || !Array.isArray(said.copies) || typeof said.mark !== "string" || !said.mark) return null;
  const copies = said.copies.map(readCopy).filter((c): c is OldPrivateCopy => c !== null);
  return copies.length === said.copies.length ? { kind: "listed", mark: said.mark, copies, cleanup } : { kind: "unlisted" };
}

export function readOldPrivateGone(stdout: string): OldPrivateGone {
  const said = answer(stdout);
  if (said?.deleted === true) return "deleted";
  if (said?.unfinished === true) return "clearing";
  if (said?.changed === true) return "changed";
  return said?.busy === true ? "busy" : "unknown";
}

export const oldPrivateArgs = (mark: unknown): string[] | null =>
  typeof mark === "string" && /^[\w-]{20,100}$/.test(mark) ? ["doctor", "--old-private", "--delete", `--shown=${mark}`, "--json"] : null;
