import type { StoredMember } from "@kiwi/channel/store.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import { isRasterMime } from "@kiwi/core/protocol.ts"

import { takeOutBlock } from "~/chat/doc/give-back"
import { arrived, backWords, boxIsFree, composerKey, giveBack, giveBackAs, isBack } from "~/chat/drafts"
import { meantBy } from "~/chat/returned"
import { givenReplies, replyTo as replyingTo } from "~/chat/reply"
import { stashText } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { aimAt, type dmsOnce } from "~/live/dm"
import { lineToBox } from "~/live/back-to-box"
import type { BackFrom } from "~/live/line-back"
import type { Pending } from "~/live/map"
import { BackInBox, DmNotYet, refusal } from "~/live/refused"
import { changeUnsent, moveToBox, newSendId, onlyHere, onRecord, outOfBox, ownMedia, returnUnsent, stoppedBy, unsentIn, withRow } from "~/live/unsent"
import { hasLeft } from "~/live/unsent-exit"
import { ownerOf, type Owner } from "~/live/unsent-shelf"
import { openedChannel, type Run } from "~/live/store"
import type { SendExtras } from "~/model"

const inRoom = (room: string, id: string, opts: SendExtras): SendOptions => {
  const re = opts.replyTo ?? opts.inThread
  return {
    kind: "msg",
    room,
    id,
    cid: id,
    ...(re !== undefined ? { re: [re] } : {}),
    ...(re !== undefined && opts.side ? { side: true } : {}),
    ...(opts.block ? { block: opts.block } : {}),
    ...ownMedia(opts.media),
    ...(opts.images?.length ? { imgs: opts.images } : {}),
  }
}

export interface DmFrom extends Pick<Run, "ch" | "me" | "messages" | "roster" | "savedPlaces" | "send" | "state"> {
  settled: boolean
  dmOnce: ReturnType<typeof dmsOnce>
}

async function toRoom<T>({ state }: DmFrom, room: string, send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (err) {
    const why = refusal(err)
    if (why === null || (state.rooms.has(room) && !/doesn't know a room/.test(why))) throw err
    throw new Error(why, { cause: err })
  }
}

export async function sendRow(from: DmFrom, owner: Owner, row: Pending, opts: SendExtras, plain: SendOptions, stillGoes: () => void): Promise<number> {
  const { where, text, id } = row
  const other = where.kind === "dm" ? where.with : null
  const now = other === null ? undefined : aimAt(from.state, other)
  const isToAgent = !!row.aim && !row.aim.person && now?.person === false && now.pk === row.aim.pk
  const isTaken = !!now && now.pk !== row.aim?.pk
  const saved = isTaken ? undefined : row.dmRoom
  const re = opts.replyTo ?? opts.inThread
  const stays = async () => {
    if (re === undefined && plain.room === undefined && plain.re === undefined) return
    const { opensTo, staysIn } = await import("~/live/where-is")
    if (re !== undefined && re > 0) await staysIn(from, re, where, other === null ? plain : undefined)
    else if (other === null) opensTo(from, plain)
  }
  await (saved === undefined ? stays() : toRoom(from, saved, stays))
  const made = other === null || isToAgent || saved !== undefined ? undefined : await (await import("~/live/dm-room")).roomMadeFor(from, other, row)
  const room = saved ?? made?.room ?? null
  const whole = async (sending: SendOptions): Promise<SendOptions> => {
    stillGoes()
    const uploads = opts.images ?? []
    if (uploads.every((u) => isRasterMime(u.mime))) return sending
    const stored = await (await import("~/live/stored-files")).withFiles(from.ch, sending, uploads)
    stillGoes()
    return stored
  }
  const insideOnly = async (into: string, sending: SendOptions): Promise<[string, SendOptions]> => {
    if (re === undefined || re < 0) return [text, sending]
    return (await import("~/live/where-is")).answering(from, into, re, text, sending)
  }
  if (room === null) {
    const [words, goes] = plain.room !== undefined && from.state.rooms.get(plain.room)?.members ? await insideOnly(plain.room, plain) : ([text, plain] as const)
    return from.send(words, await whole(goes))
  }
  if (row.dmRoom !== room) {
    changeUnsent(owner, (list) => list.map((p) => (p.id === id ? { ...p, ...(made ? { aim: made.aim } : {}), dmRoom: room } : p)))
    await onRecord(owner, id)
  }
  const [words, goes] = await insideOnly(room, inRoom(room, id, opts))
  const sending = await whole(goes)
  return toRoom(from, room, () => from.send(words, sending))
}

const told = new Set<string>()

async function tellOnlyHere(owner: Owner, id: string): Promise<void> {
  if (told.has(id) || !(await onlyHere(owner, id)) || told.has(id)) return
  told.add(id)
  announce(t("live.unsent.only.here"), "error")
}

const isReply = ({ replyTo, replyId }: Pending): boolean => replyTo !== undefined || replyId !== undefined

export async function keptOrBoxed(owner: Owner, row: Pending): Promise<void> {
  const { id, box } = row
  if (await onRecord(owner, id)) return
  if (!box || isReply(row) || !boxIsFree(box.key) || !moveToBox(owner, id)) return void tellOnlyHere(owner, id)
  giveBackAs(meantBy(row), box.key, row.text, row.images ?? [])
  announce(t("live.unsent.not.kept"), "error")
}

function answersAgain(code: string, key: string, seq: number | undefined): boolean {
  const to = openedChannel(code)?.messages.find((m) => m.seq === seq)
  if (to) givenReplies.set(key, replyingTo(to))
  return !!to
}

export function staysInBox(owner: Owner, { id, box }: Pending): boolean {
  if (!box || !isBack(box.key, id)) {
    outOfBox(owner, id)
    return false
  }
  changeUnsent(owner, (list) => list.filter((p) => p.id !== id))
  return true
}

interface Way {
  held: boolean
  byItself: boolean
  line: { back: "writer" | "gone" } | { back: "box"; from: BackFrom; isNew?: boolean }
  send: (stillGoes: () => void) => Promise<number>
  refused: (words: string) => string
  failed: (err: unknown, why: string, inBox: boolean) => void
}

export async function overRelay(member: StoredMember, row: Pending, way: Way): Promise<number> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const { id, block, images = [] } = row
  const here = (): boolean => !hasLeft(owner, member.at) && unsentIn(owner).some((p) => p.id === id && !p.byHand)
  const stillGoes = (): void => {
    const why = here() ? stoppedBy(owner, id, way.byItself) : t("live.channel.message.gone")
    if (why !== null) throw new Error(why)
  }
  const change = (part: Partial<Pending>): void => void changeUnsent(owner, (list) => list.map((p) => (p.id === id ? { ...p, ...part } : p)))
  await keptOrBoxed(owner, row)
  stillGoes()
  try {
    const seq = await way.send(stillGoes)
    change({ seq })
    if (row.box) arrived(row.box.key, id)
    return seq
  } catch (err) {
    if (!here()) throw new Error(t("live.channel.message.gone"), { cause: err })
    const why = refusal(err)
    const inBox = staysInBox(owner, row)
    if (why === null) {
      const words = err instanceof Error ? err.message : String(err)
      way.failed(err, words, inBox)
      if (inBox) throw new BackInBox(words)
      change({ failed: words, ...(err instanceof DmNotYet ? { waits: err.waits } : {}) })
      throw err
    }
    if (!inBox && !way.held && way.line.back === "box" && (block || way.line.isNew)) {
      const back = await lineToBox(member, id, way.line.from, why).catch((stays: unknown) => {
        // The files can't come along right now, so the line keeps its place with both of its buttons.
        change({ failed: stays instanceof Error ? stays.message : why, byHand: true })
        return false
      })
      if (back) announce(way.refused(backWords(why, "composer", 0)), "error")
      throw way.line.isNew ? new Error(why, { cause: err }) : err
    }
    if (block || inBox) announce(way.refused(t("live.channel.not.sent", { why })), "error")
    if (way.held || inBox) throw err
    const key = composerKey(member.code, row.where, row.inThread)
    let isLine = false
    const back = await returnUnsent(owner, id, why, () => {
      if (block) return void (way.line.back === "gone" && takeOutBlock(block.id, member.code))
      isLine = isReply(row) && !(boxIsFree(key) && answersAgain(member.code, key, row.replyTo))
      announce(way.refused(isLine ? t("live.channel.not.sent", { why }) : backWords(why, giveBack(key, row.text, images, stashText), images.length)), "error")
    })
    if (isLine) {
      const line: Pending = { ...row, id: newSendId(), failed: why, byHand: true }
      delete line.box
      changeUnsent(owner, (list) => withRow(list, line))
    }
    if (back !== "returned" || isLine) throw new Error(why, { cause: err })
    throw err
  }
}
