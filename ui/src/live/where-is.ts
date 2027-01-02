import "~/i18n/en/live-later"
import type { SendOptions } from "@kiwi/core/client.ts"
import { quotedAbove } from "@kiwi/app/quoted.ts"
import { GENERAL_ROOM, type Message as Wire } from "@kiwi/core/protocol.ts"
import { omit } from "@kiwi/core/omit.ts"
import { Rejected } from "@kiwi/core/refusals.ts"
import { findRoom, placeKey, wireRoom } from "@kiwi/core/state.ts"
import { editsAmong } from "@kiwi/core/state/older-edits.ts"
import { filedIn } from "@kiwi/core/state/places.ts"
import { openToAll } from "@kiwi/core/state/rooms.ts"
import { partnerIn, shutOut, straysTo, threadRoute, whereabouts, type Unsent, type Whereabouts } from "@kiwi/core/state/where-is.ts"
import { preview } from "~/chat/preview"
import { t } from "~/i18n/i18n"
import { roomOnly } from "~/live/answer"
import { dmOther } from "~/live/dm"
import type { Run } from "~/live/store"
import type { Where } from "~/model"
import { sameWhere } from "~/nav"

type Reader = Pick<Run, "ch" | "me" | "messages" | "savedPlaces" | "state">
type Sending = Pick<SendOptions, "room" | "task" | "to" | "dm" | "re">

const filed = (run: Pick<Run, "savedPlaces" | "state">) => filedIn(run.state, run.savedPlaces)

const unsent = (from: string, { room, task, to, dm, re }: Sending): Unsent => ({ from, room, task, to, re, ...(dm ? { dm } : {}) })

export function opensTo(run: Pick<Run, "me" | "savedPlaces" | "state">, sending: Sending): void {
  const shut = shutOut(filed(run), unsent(run.me, sending))
  if (shut?.why === "unknown") throw new Rejected(t("live.rare.place.unknown"))
  if (shut) throw new Rejected(t("live.rare.members.only", { room: findRoom(run.state, shut.room)?.name ?? shut.room }))
}

async function opened(run: Reader, seq: number): Promise<Wire | undefined> {
  const { rows } = await run.ch.olderRows(seq + 1, 1)
  const [m] = await run.ch.openRows(rows)
  return m && !("unread" in m) && m.seq === seq ? m : undefined
}

export async function whereIs(run: Reader, seq: number): Promise<Whereabouts> {
  const walk = whereabouts(filed(run), seq)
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

export async function answerAt(run: Reader, m: Wire, also: readonly number[] = []): Promise<Sending> {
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
  if (straysTo(filed(run), { from: run.me, ...sending }, { place: at.place, room }) !== undefined) throw new Rejected(t("live.rare.place.unknown"))
  opensTo(run, sending)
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

export async function answering(run: Reader, room: string, seq: number, text: string, sending: SendOptions): Promise<[string, SendOptions]> {
  const at = await whereIs(run, seq)
  if (at.agrees && at.place.kind === "main" && at.room === room) return [text, sending]
  const alone = omit(sending, "re", "side")
  if (at.room === undefined || !openToAll(run.state, at.room) || run.state.deleted.has(seq)) return [text, alone]
  const row = async (n: number): Promise<Wire | undefined> => run.messages.find((m) => m.seq === n) ?? (await opened(run, n))
  const answered = await row(seq)
  const later = run.state.olderEdits.get(seq)
  const edit = later === undefined ? undefined : await row(later)
  const words = later === undefined ? (run.state.edits.get(seq)?.body ?? answered?.body) : editsAmong(run.state, answered && edit ? [answered, edit] : []).get(seq)?.body
  return [quotedAbove(preview(words ?? ""), text), alone]
}

export async function staysIn(run: Reader, seq: number, where: Where, sending: Sending = {}): Promise<void> {
  const { place, room, agrees } = await whereIs(run, seq)
  const specOf = (at: Where) => (at.kind === "room" ? wireRoom(run.state, at.room).spec : undefined)
  if (agrees && place.kind === "main" && room === undefined && where.kind === "room" && specOf(where) === undefined) return opensTo(run, { ...roomOnly(run.state, where.room), ...sending, re: [seq] })
  const real = await placeOf(run, seq)
  const shown: Where = where.kind === "task" && !run.state.tasks.has(where.task) ? { kind: "room", room: GENERAL_ROOM } : where
  const inMainChat = shown.kind === "room" && shown.room === GENERAL_ROOM && specOf(real) !== undefined
  const strays = (specOf(real) !== undefined || Object.keys(sending).length > 0) && straysTo(filed(run), unsent(run.me, { ...sending, re: [seq] }), { place, room }) !== undefined
  if (strays || (!inMainChat && !sameWhere(real, shown))) throw new Rejected(t("live.rare.place.unknown"))
  opensTo(run, { ...roomOnly(run.state, room), re: [seq] })
}
