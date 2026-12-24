import type { OldPrivate, OldPrivateCopy } from "./bridge.ts";

const COPIES_MAX = 200;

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
  return {
    mark: said.mark,
    copies: said.copies
      .slice(0, COPIES_MAX)
      .map(readCopy)
      .filter((c): c is OldPrivateCopy => c !== null),
  };
}

export const readOldPrivateGone = (stdout: string): boolean => answer(stdout)?.deleted === true;

export const oldPrivateArgs = (mark: unknown): string[] | null =>
  typeof mark === "string" && /^[\w-]{20,100}$/.test(mark) ? ["doctor", "--old-private", "--delete", `--shown=${mark}`, "--json"] : null;
