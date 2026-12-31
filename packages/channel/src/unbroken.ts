import type { Message } from "@kiwi/core/protocol.ts";

export interface Trimmed {
  from: number;
  upTo: number;
}

export function unbrokenFrom(messages: readonly Message[], unread: readonly number[], trimmed: Trimmed | null): number {
  const last = messages.at(-1);
  if (!last) return Infinity;
  const held = new Set(unread);
  for (const m of messages) held.add(m.seq);
  let from = last.seq;
  while (held.has(from - 1)) from--;
  return trimmed?.upTo === from - 1 ? Math.min(from, trimmed.from) : from;
}
