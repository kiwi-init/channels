import { omit } from "./omit.ts";
import type { Message } from "./protocol.ts";
import type { ChannelState } from "./state.ts";

export const DELETED = "[deleted]";

export function asKept(m: Message, state: Pick<ChannelState, "deleted">): Message {
  if (state.deleted.has(m.seq)) return { ...omit(m, "imgs", "files", "block"), body: DELETED };
  return m.ev?.op === "msg.edit" && state.deleted.has(m.ev.seq) ? { ...m, ev: { ...m.ev, body: DELETED } } : m;
}
