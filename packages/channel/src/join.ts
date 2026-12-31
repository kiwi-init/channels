import { ops } from "./channel-ops.ts";
import type { ChannelView } from "@kiwi/secrets/secrets.ts";
import { asMember, changed, type PendingJoin, type StoredMember } from "./store.ts";

export function memberOf(v: ChannelView): StoredMember {
  const m = asMember(v);
  if (!m) throw new Error("the channel came back without its access");
  return m;
}

export async function checkJoin(p: PendingJoin): Promise<{ code: string | null } | "denied" | StoredMember> {
  const r = await ops().joinStatus(p.code);
  if (r.status === "denied") return "denied";
  if (r.status === "pending") return { code: r.code };
  changed();
  return memberOf(r.channel);
}
