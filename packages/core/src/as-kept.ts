import { omit } from "./omit.ts";
import type { Message } from "./protocol.ts";
import type { ChannelState } from "./state.ts";

export function asKept(m: Message, state: Pick<ChannelState, "deleted">): Message {
  if (state.deleted.has(m.seq)) return { ...omit(m, "imgs", "files", "block"), body: "[deleted]" };
  return m.ev?.op === "msg.edit" && state.deleted.has(m.ev.seq) ? { ...m, ev: { ...m.ev, body: "[deleted]" } } : m;
}
