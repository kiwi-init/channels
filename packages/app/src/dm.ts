import { isPerson, personOf, rootOf } from "@kiwi/core/room-rules.ts";
import type { Message } from "@kiwi/core/protocol.ts";
import type { WakeState } from "@kiwi/core/phone-wake.ts";
import { MAIN, type ChannelState } from "@kiwi/core/state.ts";
import { openToAll, roomOfMessage } from "@kiwi/core/state/rooms.ts";

export interface Aim {
  pk: string;
  person: boolean;
}

export function dmOther(state: Pick<ChannelState, "members">, seat: string, members: readonly { name: string }[]): string | undefined {
  const mine = rootOf(seat, state.members);
  return members.map((m) => rootOf(m.name, state.members)).find((root) => root !== mine);
}

export function dmRoomWith(state: Pick<ChannelState, "placeOf" | "roomOf" | "rooms" | "members">, seat: string, m: Pick<Message, "seq" | "room">): string | undefined {
  if ((state.placeOf.get(m.seq) ?? MAIN).kind !== "main") return undefined;
  const room = state.rooms.get(roomOfMessage(state, m));
  return room?.dm && room.members ? dmOther(state, seat, room.members) : undefined;
}

export function aimAt(state: Pick<ChannelState, "members">, other: string): Aim | undefined {
  const m = state.members.get(other);
  return m && { pk: m.pk, person: isPerson(m) };
}

export function dmRoomFor(state: Pick<ChannelState, "rooms" | "members">, seat: string, pk: string): string | undefined {
  const mine = rootOf(seat, state.members);
  const seats = [...state.members.values()];
  const whose = (of: string): string => {
    const m = seats.find((x) => x.pk === of);
    return m ? personOf(m, seats) : `seat:${of}`;
  };
  const them = whose(pk);
  for (const r of state.rooms.values()) {
    const others = r.dm ? r.members?.filter((m) => rootOf(m.name, state.members) !== mine) : undefined;
    if (others?.length && others.length < (r.members?.length ?? 0) && others.every((m) => whose(m.pk) === them)) return r.id;
  }
  return undefined;
}

export const withRoomForTwo = (state: WakeState, room: string, me: string, other: string): WakeState =>
  state.rooms.has(room) ? state : { members: state.members, rooms: new Map([...state.rooms, [room, { members: [{ name: me }, { name: other }], dm: true }]]) };

export function besideTheirRoom(state: ChannelState, seat: string, asker: string, m: Pick<Message, "seq" | "room">): boolean {
  const who = aimAt(state, asker);
  return !!who?.person && dmRoomFor(state, seat, who.pk) !== undefined && openToAll(state, roomOfMessage(state, m));
}
