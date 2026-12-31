import { roomOfMessage } from "@kiwi/app/rooms.ts"
import type { Message } from "@kiwi/core/protocol.ts"
import { personOf, rootOf } from "@kiwi/core/room-rules.ts"
import { docThread } from "@kiwi/core/doc/threads.ts"
import { dmPlace, isPerson, MAIN, type ChannelState } from "@kiwi/core/state.ts"
import type { Channel, DmAim } from "~/model"

export function dmRoomOf(state: Pick<ChannelState, "rooms" | "members">, seat: string, other: string): string | undefined {
  const mine = rootOf(seat, state.members)
  for (const r of state.rooms.values()) {
    if (!r.dm || !r.members) continue
    const people = new Set(r.members.map((m) => rootOf(m.name, state.members)))
    if (people.size === 2 && people.has(mine) && people.has(other)) return r.id
  }
  return undefined
}

export function dmDocOf(state: Pick<ChannelState, "rooms" | "members">, seat: string, other: string): string | undefined {
  const id = dmRoomOf(state, seat, other)
  const [a, b, ...more] = (id ? state.rooms.get(id)?.members : undefined) ?? []
  return a && b && !more.length ? docThread(dmPlace(a.name, b.name)) : undefined
}

export function dmOther(state: Pick<ChannelState, "members">, seat: string, members: readonly { name: string }[]): string | undefined {
  const mine = rootOf(seat, state.members)
  return members.map((m) => rootOf(m.name, state.members)).find((root) => root !== mine)
}

export function dmRoomWith(state: Pick<ChannelState, "placeOf" | "roomOf" | "rooms" | "members">, seat: string, m: Pick<Message, "seq" | "room">): string | undefined {
  if ((state.placeOf.get(m.seq) ?? MAIN).kind !== "main") return undefined
  const room = state.rooms.get(roomOfMessage(state, m))
  return room?.dm && room.members ? dmOther(state, seat, room.members) : undefined
}

export const dmInRoom = (channel: Pick<Channel, "people">, other: string): boolean => channel.people.some((p) => p.name === other && p.kind === "human")

export function aimAt(state: Pick<ChannelState, "members">, other: string): DmAim | undefined {
  const m = state.members.get(other)
  return m && { pk: m.pk, person: isPerson(m) }
}

export function stillNamed(state: Pick<ChannelState, "members">, name: string, { pk, person }: DmAim): boolean {
  const now = state.members.get(name)
  if (!now) return false
  const seats = [...state.members.values()]
  const meant = seats.find((x) => x.pk === pk)
  return now.pk === pk || (person && isPerson(now) && !!meant && personOf(now, seats) === personOf(meant, seats))
}

export function dmRoomFor(state: Pick<ChannelState, "rooms" | "members">, seat: string, pk: string): string | undefined {
  const mine = rootOf(seat, state.members)
  const seats = [...state.members.values()]
  const whose = (of: string): string => {
    const m = seats.find((x) => x.pk === of)
    return m ? personOf(m, seats) : `seat:${of}`
  }
  const them = whose(pk)
  for (const r of state.rooms.values()) {
    const others = r.dm ? r.members?.filter((m) => rootOf(m.name, state.members) !== mine) : undefined
    if (others?.length && others.length < (r.members?.length ?? 0) && others.every((m) => whose(m.pk) === them)) return r.id
  }
  return undefined
}

export function dmsOnce(): (other: string, make: () => Promise<string | undefined>) => Promise<string | undefined> {
  const making = new Map<string, Promise<string | undefined>>()
  return (other, make) => {
    const had = making.get(other)
    if (had) return had
    const next = make()
    making.set(other, next)
    void next.then(
      (room) => {
        if (room === undefined) making.delete(other)
      },
      () => making.delete(other)
    )
    return next
  }
}
