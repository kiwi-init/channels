import { roomLast, roomOfMessage, roomSeenKey } from "@kiwi/app/rooms.ts"
import type { Reader } from "@kiwi/channel/reader.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import { rootOf } from "@kiwi/core/room-rules.ts"
import { dmPlace, isPerson, placeKey, type ChannelState } from "@kiwi/core/state.ts"
import type { AsideOf } from "~/live/aside"
import { noteShown } from "~/live/asides-from"
import { dmOther, dmRoomWith } from "~/live/dm"
import { passed } from "~/live/late"
import { shownRoom, shownRoomOf } from "~/live/spec-room"
import type { Where } from "~/model"
import { asideKey, asideOfKey, markSeenIn, seenAt, seenIn, shownKey, shownMark, shownPart } from "@kiwi/app/threads.ts"

export function seenKeyOf(state: Pick<ChannelState, "members">, where: Where, me: string): string {
  if (where.kind === "room") return roomSeenKey(where.room)
  if (where.kind === "dm") return placeKey(dmPlace(rootOf(me, state.members), where.with))
  if (where.kind === "theirs") return placeKey(dmPlace(...where.between))
  return placeKey({ kind: "task", task: where.task })
}

export const isGeneral = (where: Where): boolean => where.kind === "room" && where.room === GENERAL_ROOM

function agentIn(state: ChannelState, where: Where): string | undefined {
  const name = isGeneral(where) ? state.lead : where.kind === "dm" && where.with !== state.lead ? where.with : null
  const agent = name === null ? undefined : state.members.get(name)
  return agent && !isPerson(agent) ? rootOf(agent.name, state.members) : undefined
}

function notPastUnread(marks: Record<string, number>, messages: readonly Wire[], state: ChannelState, seen: Readonly<Record<string, number>>, writer: AsideOf): Record<string, number> {
  const general = roomSeenKey(GENERAL_ROOM)
  const read = Math.max(seenAt(seen, general), marks[general] ?? 0)
  const out = { ...marks }
  for (const m of messages) {
    const key = asideKey(rootOf(m.from, state.members))
    if (m.seq <= read || m.seq > (out[key] ?? 0) || m.kind === "event" || writer(m)) continue
    if ((state.placeOf.get(m.seq)?.kind ?? "main") === "main" && shownRoomOf(state, m) === GENERAL_ROOM) out[key] = m.seq - 1
  }
  return out
}

export function marksOf(
  state: ChannelState,
  where: Where,
  me: string,
  upTo: number,
  apart?: { messages: readonly Wire[]; seen: Readonly<Record<string, number>>; writer: AsideOf }
): Record<string, number> {
  const here = { [seenKeyOf(state, where, me)]: upTo }
  const agent = apart && agentIn(state, where)
  const shown = agent === undefined ? undefined : apart?.messages.findLast((m) => apart.writer(m) === agent)
  if (!apart || agent === undefined || !shown) return here
  const direct = where.kind === "dm" ? lastIn(apart.messages, state, me, where) : upTo
  return notPastUnread({ ...(direct ? { [seenKeyOf(state, where, me)]: direct } : {}), [asideKey(agent)]: shown.seq }, apart.messages, state, apart.seen, apart.writer)
}

function shownNow(seen: Readonly<Record<string, number>>, agent: string, from: number, upTo: number): number {
  const was = shownPart(seen, agent)
  const joins = was && from <= was.upTo + 1 && was.from <= upTo + 1
  return shownMark(joins ? { from: Math.min(was.from, from), upTo: Math.max(was.upTo, upTo) } : { from, upTo })
}

function unbrokenFrom(messages: readonly Wire[]): number {
  let from = messages.at(-1)?.seq ?? 0
  for (const { seq } of [...messages].reverse()) {
    if (seq < from - 1) break
    from = seq
  }
  return from
}

export function vouchedFor(marks: Readonly<Record<string, number>>, seen: Readonly<Record<string, number>>, messages: readonly Wire[]): Record<string, number> {
  const general = roomSeenKey(GENERAL_ROOM)
  const first = unbrokenFrom(messages)
  if (first <= Math.max(seenAt(seen, general), marks[general] ?? 0) + 1) return { ...marks }
  return Object.fromEntries(
    Object.entries(marks).flatMap(([key, upTo]) => {
      const agent = asideOfKey(key)
      if (agent === undefined) return [[key, upTo]]
      return upTo < first ? [] : [[shownKey(agent), shownNow(seen, agent, first, upTo)]]
    })
  )
}

export const markRead = (reader: Reader, marks: Readonly<Record<string, number>>, messages: readonly Wire[]): void => markSeenIn(reader, vouchedFor(marks, seenIn(reader), messages))

function isIn(state: ChannelState, where: Where, me: string, writer?: AsideOf): (m: Wire) => boolean {
  const key = seenKeyOf(state, where, me)
  const agent = agentIn(state, where)
  return (m) => {
    const by = writer?.(m)
    return by === undefined ? readKeyOf(state, m, me) === key : by === agent
  }
}

export function readPlace(reader: Reader, state: ChannelState, where: Where, me: string, upTo: number, messages: readonly Wire[], writer?: AsideOf): void {
  const agent = writer && agentIn(state, where)
  if (agent !== undefined)
    noteShown(
      reader,
      messages.flatMap((m) => (writer?.(m) === agent ? [m.seq] : []))
    )
  markRead(reader, marksOf(state, where, me, upTo, writer && { messages, seen: seenIn(reader), writer }), messages)
  passed(reader, messages, upTo, "place", isIn(state, where, me, writer))
}

export function asidesRead(messages: readonly Wire[], state: ChannelState, me: string, seen: Readonly<Record<string, number>>, writer: AsideOf, from: number): Record<string, number> {
  const marks: Record<string, number> = {}
  for (const m of messages) {
    const agent = m.seq > from ? writer(m) : undefined
    if (agent !== undefined && seen[asideKey(agent)] === undefined && seen[placeKey(dmPlace(rootOf(me, state.members), agent))] === m.seq) marks[asideKey(agent)] = m.seq
  }
  return notPastUnread(marks, messages, state, seen, writer)
}

export function lastIn(messages: readonly Wire[], state: ChannelState, me: string, where: Where, asideOf?: AsideOf): number {
  const key = seenKeyOf(state, where, me)
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!m || m.kind === "event") continue
    const aside = asideOf?.(m)
    if (aside) {
      if (where.kind === "dm" && where.with === aside) return m.seq
      continue
    }
    const place = state.placeOf.get(m.seq) ?? { kind: "main" as const }
    if (where.kind === "dm" && place.kind === "main") {
      const room = state.rooms.get(roomOfMessage(state, m))
      const mine = rootOf(me, state.members)
      if (room?.dm && room.members?.some((x) => rootOf(x.name, state.members) === mine) && dmOther(state, me, room.members) === where.with) return m.seq
    }
    const at = place.kind === "main" ? roomSeenKey(shownRoomOf(state, m)) : placeKey(place)
    if (at === key) return m.seq
  }
  return 0
}

function readKeyOf(state: ChannelState, m: Wire, me: string): string {
  const place = state.placeOf.get(m.seq) ?? { kind: "main" as const }
  if (place.kind !== "main") return placeKey(place)
  const id = shownRoomOf(state, m)
  const room = state.rooms.get(id)
  const mine = rootOf(me, state.members)
  const other = room?.dm && room.members?.some((x) => rootOf(x.name, state.members) === mine) ? dmOther(state, me, room.members) : undefined
  return other ? placeKey(dmPlace(mine, other)) : roomSeenKey(id)
}

export function firstMarks(state: ChannelState, messages: readonly Wire[], seat: string): Record<string, number> {
  const marks: Record<string, number> = {}
  for (const [k, v] of state.places) marks[k] = v.last
  for (const [id, seq] of roomLast(state, messages)) {
    const key = roomSeenKey(shownRoom(id))
    marks[key] = Math.max(marks[key] ?? 0, seq)
  }
  const me = rootOf(seat, state.members)
  for (const m of messages) {
    const other = dmRoomWith(state, seat, m)
    if (!other) continue
    const key = placeKey(dmPlace(me, other))
    marks[key] = Math.max(marks[key] ?? 0, m.seq)
  }
  return marks
}

export function seenByThread(messages: readonly Wire[], state: ChannelState, me: string, root: number, seen: Readonly<Record<string, number>>): Record<string, number> {
  const inThread = (m: Wire) => m.seq === root || state.threadOf.get(m.seq) === root
  const keys = new Set(messages.filter(inThread).map((m) => readKeyOf(state, m, me)))
  const mine = rootOf(me, state.members)
  const marks: Record<string, number> = {}
  for (const key of keys) {
    const from = seenAt(seen, key)
    let mark = from
    let next = from + 1
    for (const m of messages) {
      if (m.seq <= from) continue
      if (m.seq !== next) break
      next = m.seq + 1
      if (readKeyOf(state, m, me) !== key) continue
      if (inThread(m)) mark = m.seq
      else if (m.kind !== "event" && rootOf(m.from, state.members) !== mine) break
    }
    if (mark > from) marks[key] = mark
  }
  return marks
}
