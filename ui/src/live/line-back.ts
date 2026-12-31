import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import type { StoredMember } from "@kiwi/channel/store.ts"

import { takeOutBlock } from "~/chat/doc/give-back"
import { backWords, boxIsFree, composerKey, giveBack, giveBackAs, type Placed } from "~/chat/drafts"
import { stashText } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { appCan } from "~/live/app-can"
import type { Pending } from "~/live/map"
import { returnUnsent, unsentIn } from "~/live/unsent"
import { ownerOf } from "~/live/unsent-shelf"
import type { Upload } from "~/model"

export type FilesFrom = Pick<ChannelLink, "image" | "fileData">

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

export async function lineToBox(member: StoredMember, row: Pending, from: FilesFrom, why: string): Promise<{ placed: Placed; lost: number } | null> {
  const { id, block, replyTo, replyId, replyFrom, text } = row
  const key = row.box?.key ?? composerKey(member.code, row.where, row.inThread)
  const { files, missing } = await filesOf(from, row)
  if (files.length && !boxIsFree(key)) throw new Error(t("live.unsent.box.in.use"))
  let placed: Placed = "composer"
  const went = await returnUnsent(ownerOf(member.access.roomId, member.identity.pk), id, why, () => {
    if (boxIsFree(key))
      giveBackAs({ id, ...(replyTo === undefined ? {} : { replyTo }), ...(replyId === undefined ? {} : { replyId }), ...(replyFrom === undefined ? {} : { replyFrom }) }, key, text, files)
    else placed = giveBack(key, text, files, stashText)
    if (block) takeOutBlock(block.id, member.code)
  })
  if (went === "kept") throw new Error(t("live.unsent.not.removed"))
  if (went === "gone") return null
  if (missing) announce(t("live.unsent.files.left.out"), "error")
  return { placed, lost: files.length }
}

export async function discardLine(member: StoredMember, key: number, from: FilesFrom): Promise<void> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const p = unsentIn(owner).find((x) => x.key === key)
  if (!p) return
  const why = p.failed ?? t("chat.message.not.sent")
  if (p.block && !p.lostImages) {
    const back = await lineToBox(member, p, from, why)
    if (back?.placed === "stash") announce(backWords(why, back.placed, back.lost))
  } else if ((await returnUnsent(owner, p.id, why)) === "kept") throw new Error(t("live.unsent.not.removed"))
}
