import type { Member } from "./membership.ts";

type Listed = Pick<Member, "pk" | "owner" | "active" | "unverified">;

export const leftUnsaid = (members: readonly Listed[], gone: ReadonlyMap<string, number>): string[] => members.flatMap((m) => (m.active || m.owner || m.unverified || gone.has(m.pk) ? [] : [m.pk]));
