import "~/i18n/en/chat-message"
import "~/i18n/en/live-later"
import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import { personOf } from "@kiwi/core/room-rules.ts"
import { isPerson, type ChannelState } from "@kiwi/core/state.ts"
import type { StoredMember } from "@kiwi/channel/store.ts"

import { takeOutBlock } from "~/chat/doc/give-back"
import { arrived, attached, composerKey, drafts, giveBackAs, isBoxEmpty, whileBack, type Placed, type Returned } from "~/chat/drafts"
import { keepReturned, meantBy, sameness } from "~/chat/returned"
import { stashReturned } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import { announce, copyText } from "~/kit/toasts"
import { appCan } from "~/live/app-can"
import type { Pending } from "~/live/map"
import { openedChannel } from "~/live/store"
import { changeUnsent, returnUnsent, unsentIn } from "~/live/unsent"
import { ownerOf } from "~/live/unsent-shelf"
import type { DmAim, Upload } from "~/model"

type FilesFrom = Pick<ChannelLink, "image" | "fileData">

export interface BackFrom {
  files: FilesFrom
  state: Pick<ChannelState, "members">
}

const isRead = (f: { data: string | null }): f is Upload => f.data !== null

async function filesOf(from: FilesFrom, { images = [], media }: Pending): Promise<{ files: readonly Upload[]; missing: boolean }> {
  if (images.length || !media) return { files: images, missing: false }
  if (media.files.length && !(await appCan("fileData"))) throw new Error(t("live.actions.update.for.media"))
  const all = await Promise.all([
    ...media.imgs.map(async ({ name, mime, ref }) => ({ name, mime, data: await from.image({ name, mime, ref }) })),
    ...media.files.map(async (f) => ({ name: f.name, mime: f.mime, data: await from.fileData({ ...f, pieces: [...f.pieces] }) })),
  ])
  const files = all.filter(isRead)
  return { files, missing: files.length < all.length }
}

export function stillNamed(state: Pick<ChannelState, "members">, name: string, { pk, person }: DmAim): boolean {
  const now = state.members.get(name)
  if (!now) return false
  const seats = [...state.members.values()]
  const meant = seats.find((x) => x.pk === pk)
  return now.pk === pk || (person && isPerson(now) && !!meant && personOf(now, seats) === personOf(meant, seats))
}

async function lineGivenBack(message: Returned, key: string, text: string, images: readonly Upload[]): Promise<boolean> {
  const line = { ...message, same: sameness(text, images, message.replyTo ?? message.replyId) }
  giveBackAs(line, key, text, images)
  return keepReturned(key, line) && drafts.isSaved(key) && (!images.length || (await attached.isSaved(key)))
}

const isWordsOnly = (row: Pending, files: readonly Upload[]): boolean => !files.length && Object.keys(meantBy(row)).length === 1

type Asked = "person" | "retry" | "send"

async function moveLine(member: StoredMember, id: string, from: BackFrom, why: string, asked: Asked): Promise<Placed | "taken" | "unsaved" | "missing" | "gone"> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const row = unsentIn(owner).find((p) => p.id === id)
  if (!row) return "gone"
  const { aim, block, text, where } = row
  const key = row.box?.key ?? composerKey(member.code, where, row.inThread)
  const { files, missing } = await filesOf(from.files, row)
  const isShort = missing && asked !== "person"
  let isTaken = false
  let unstash = () => {}
  let isLate = false
  const went = await returnUnsent(
    owner,
    id,
    why,
    () => block && takeOutBlock(block.id, member.code),
    async () => {
      isTaken = !(await isBoxEmpty(key))
      if (isLate || isShort) return "no"
      if (isTaken) {
        const undo = asked === "send" && isWordsOnly(row, files) ? stashReturned(key, text) : null
        if (undo) unstash = undo
        return undo ? "saved" : "no"
      }
      return (await lineGivenBack(meantBy(row), key, text, files)) ? "saved" : "unsaved"
    }
  )
  isLate = true
  if (went !== "returned") unstash()
  if (went === "gone") return "gone"
  if (went === "kept" && isTaken) return "taken"
  if (went === "kept" && isShort) return "missing"
  if (went === "kept") {
    arrived(key, id)
    return "unsaved"
  }
  if (isTaken) return "stash"
  if (missing) announce(t("live.unsent.files.left.out"), "error")
  if (where.kind === "dm" && aim && !stillNamed(from.state, where.with, aim))
    announce(t("live.unsent.not.theirs", { name: where.with }), "error", {
      label: t("chat.message.copy.text"),
      run: () => void copyText(text),
      lasts: { key: `back:${key}`, until: whileBack(key, id) },
    })
  return "composer"
}

export async function lineToBox(member: StoredMember, id: string, from: BackFrom, why: string, asked: "person" | "retry"): Promise<boolean> {
  const went = await moveLine(member, id, from, why, asked)
  if (went === "taken") throw new Error(t("live.unsent.box.in.use"))
  if (went === "unsaved") throw new Error(t("live.unsent.not.removed"))
  if (went === "missing") throw new Error(why)
  return went === "composer"
}

const answersShown = (code: string, { replyTo, replyId }: Pending): boolean => (replyTo === undefined && replyId === undefined) || !!openedChannel(code)?.messages.some((m) => m.seq === replyTo)

export async function refusedBack(member: StoredMember, id: string, from: BackFrom, why: string): Promise<Placed | null> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const stays = (failed: string): null => {
    changeUnsent(owner, (list) => list.map((p) => (p.id === id ? { ...p, failed, byHand: true } : p)))
    return null
  }
  const row = unsentIn(owner).find((p) => p.id === id)
  if (row && !answersShown(member.code, row)) return stays(why)
  try {
    const went = await moveLine(member, id, from, why, "send")
    return went === "composer" || went === "stash" ? went : null
  } catch (err) {
    // The files can't come along right now, so the line keeps its place with both of its buttons.
    return stays(err instanceof Error ? err.message : why)
  }
}

export async function discardLine(member: StoredMember, key: number, from: BackFrom): Promise<void> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const p = unsentIn(owner).find((x) => x.key === key)
  if (!p) return
  const why = p.failed ?? t("chat.message.not.sent")
  if (p.block && !p.lostImages) await lineToBox(member, p.id, from, why, "person")
  else if ((await returnUnsent(owner, p.id, why)) === "kept") throw new Error(t("live.unsent.not.removed"))
}
