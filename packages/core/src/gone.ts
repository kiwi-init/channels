import type { GoneHow } from "./protocol.ts";

export const GONE_WORDS: Record<GoneHow, string> = { owner: "the owner removed this key", left: "this key left the channel" };

export function goneHow(text: string): GoneHow | null {
  if (text.includes(GONE_WORDS.owner)) return "owner";
  if (text.includes(GONE_WORDS.left)) return "left";
  return null;
}
