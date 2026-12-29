import "~/i18n/en/live-later"
import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { placeKey, wireRoom } from "@kiwi/core/state.ts"
import { partnerIn, straysTo, threadRoute, whereabouts, type Whereabouts } from "@kiwi/core/state/where-is.ts"
import { t } from "~/i18n/i18n"
import { roomOnly } from "~/live/answer"
import { dmOther } from "~/live/dm"
import type { Run } from "~/live/store"
import type { Where } from "~/model"
import { sameWhere } from "~/nav"

type Reader = Pick<Run, "ch" | "me" | "messages" | "state">

async function opened(run: Reader, seq: number): Promise<Wire | undefined> {
  const { rows } = await run.ch.olderRows(seq + 1, 1)
  const [m] = await run.ch.openRows(rows)
  return m && !("unread" in m) && m.seq === seq ? m : undefined
}

export async function whereIs(run: Reader, seq: number): Promise<Whereabouts> {
  const walk = whereabouts(run.state, seq)
  let step = walk.next()
  while (!step.done) {
    const up = step.value
    step = walk.next(run.messages.find((m) => m.seq === up) ?? (await opened(run, up)))
  }
  if (!step.value) throw new Rejected(t("live.rare.place.unknown"))
  return step.value
}

async function beside(run: Reader, at: Whereabouts, room: string | undefined, seq: number): Promise<Whereabouts | null> {
  try {
    const other = await whereIs(run, seq)
    const same = other.agrees && placeKey(other.place) === placeKey(at.place) && (room === undefined || other.room === undefined || other.room === room)
    return same ? other : null
  } catch {
    // The answer still goes to the message on the card; a second one that can't be opened is left out.
    return null
  }
}

export async function answerAt(run: Reader, m: Wire, also: readonly number[] = []): Promise<Pick<SendOptions, "room" | "task" | "to" | "dm" | "re">> {
  const at = await whereIs(run, m.seq)
  if (!at.agrees) throw new Rejected(t("live.rare.place.unknown"))
  const route = threadRoute(run.state, run.me, at, [m.from])
  if ("refused" in route) throw new Rejected(t("live.channel.theirs"))
  const re = [m.seq]
  let room = at.room
  for (const seq of also) {
    const other = re.includes(seq) ? null : await beside(run, at, room, seq)
    if (!other || (room === undefined && wireRoom(run.state, other.room).spec !== undefined)) continue
    re.push(seq)
    room ??= other.room
  }
  const sending = { ...roomOnly(run.state, room), ...route, re }
  if (straysTo(run.state, { from: run.me, ...sending }, { place: at.place, room }) !== undefined) throw new Rejected(t("live.rare.place.unknown"))
  return sending
}

export async function placeOf(run: Reader, seq: number): Promise<Where> {
  const { place, room, agrees } = await whereIs(run, seq)
  if (!agrees) throw new Rejected(t("live.rare.place.unknown"))
  if (place.kind === "task") return { kind: "task", task: place.task }
  if (place.kind === "dm") {
    const other = partnerIn(run.state, run.me, place)
    if (other === undefined) throw new Rejected(t("live.channel.theirs"))
    return { kind: "dm", with: other }
  }
  const inside = room === undefined ? undefined : run.state.rooms.get(room)
  const other = inside?.dm && inside.members ? dmOther(run.state, run.me, inside.members) : undefined
  return other === undefined ? { kind: "room", room: room ?? GENERAL_ROOM } : { kind: "dm", with: other }
}

export async function staysIn(run: Reader, seq: number, where: Where): Promise<void> {
  const { place, room, agrees } = await whereIs(run, seq)
  const specOf = (at: Where) => (at.kind === "room" ? wireRoom(run.state, at.room).spec : undefined)
  if (agrees && place.kind === "main" && room === undefined && where.kind === "room" && specOf(where) === undefined) return
  const real = await placeOf(run, seq)
  const shown: Where = where.kind === "task" && !run.state.tasks.has(where.task) ? { kind: "room", room: GENERAL_ROOM } : where
  const inMainChat = shown.kind === "room" && shown.room === GENERAL_ROOM && specOf(real) !== undefined
  const strays = specOf(real) !== undefined && straysTo(run.state, { from: run.me, re: [seq] }, { place, room }) !== undefined
  if (strays || (!inMainChat && !sameWhere(real, shown))) throw new Rejected(t("live.rare.place.unknown"))
}
