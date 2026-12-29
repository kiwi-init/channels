import type { OldPrivate, OldPrivateCopy, OldPrivateGone } from "./bridge.ts";

const time = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function readCopy(x: unknown): OldPrivateCopy | null {
  if (!x || typeof x !== "object") return null;
  const { channel, messages, first, last } = x as Record<string, unknown>;
  if (typeof messages !== "number" || !Number.isSafeInteger(messages) || messages < 0) return null;
  return { channel: typeof channel === "string" && channel ? channel : null, messages, first: time(first), last: time(last) };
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
  if (!said || !Array.isArray(said.copies) || typeof said.mark !== "string" || !said.mark) return null;
  const copies = said.copies.map(readCopy).filter((c): c is OldPrivateCopy => c !== null);
  return copies.length === said.copies.length ? { kind: "listed", mark: said.mark, copies } : { kind: "unlisted" };
}

export function readOldPrivateGone(stdout: string): OldPrivateGone {
  const said = answer(stdout);
  if (said?.deleted === true) return said.finished === true ? "deleted" : "clearing";
  return said?.changed === true ? "changed" : "unknown";
}

export const oldPrivateArgs = (mark: unknown): string[] | null =>
  typeof mark === "string" && /^[\w-]{20,100}$/.test(mark) ? ["doctor", "--old-private", "--delete", `--shown=${mark}`, "--json"] : null;
