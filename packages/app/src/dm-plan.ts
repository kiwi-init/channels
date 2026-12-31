import { personOf } from "@kiwi/core/room-rules.ts";
import { isPerson, type ChannelState, type Roster } from "@kiwi/core/state.ts";
import { dmRoomFor, type Aim } from "./dm.ts";

export type DmHold = "left" | "old" | "other" | "unclear";

export type DmPlan =
  | { kind: "room"; room: string; aim: Aim }
  | { kind: "open"; aim: Aim }
  | { kind: "make"; seat: { name: string; pk: string; xpk: string }; aim: Aim }
  | { kind: "hold"; why: DmHold };

interface Channel {
  me: string;
  state: Pick<ChannelState, "rooms" | "members">;
  roster: readonly (Roster[number] & { xpk?: string })[];
}

const hold = (why: DmHold): DmPlan => ({ kind: "hold", why });

export function dmPlan({ me, state, roster }: Channel, name: string, { aim, dmRoom }: { aim?: Aim | undefined; dmRoom?: string | undefined } = {}): DmPlan {
  const whose = (pk: string): string => {
    const r = roster.find((x) => x.pk === pk);
    return r ? personOf(r, roster) : `seat:${pk}`;
  };
  const named = roster.filter((r) => r.name === name);
  if (!aim && new Set(named.map((r) => whose(r.pk))).size > 1) return hold("unclear");
  const seat = named.find((r) => r.active);
  const latest = seat ?? named[0];
  const meant = aim?.pk ?? latest?.pk;
  if (meant === undefined || !latest) return hold("left");
  if (seat && (whose(seat.pk) !== whose(meant) || (aim?.person && !isPerson(seat)))) return hold("other");
  const to = aim ?? { pk: meant, person: isPerson(latest) };
  const had = dmRoom ?? (to.person || isPerson(latest) ? dmRoomFor(state, me, meant) : undefined);
  if (had !== undefined) return { kind: "room", room: had, aim: to };
  if (!seat) return hold("left");
  if (!isPerson(seat)) return { kind: "open", aim: to };
  const { pk, xpk } = seat;
  return xpk ? { kind: "make", seat: { name, pk, xpk }, aim: to } : hold("old");
}
