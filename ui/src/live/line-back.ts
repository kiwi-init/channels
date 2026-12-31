import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import type { ChannelState } from "@kiwi/core/state.ts"
import type { StoredMember } from "@kiwi/channel/store.ts"

import { takeOutBlock } from "~/chat/doc/give-back"
import { arrived, composerKey, isBoxEmpty, lineGivenBack, whileBack } from "~/chat/drafts"
import { meantBy } from "~/chat/returned"
import { t } from "~/i18n/i18n"
import { announce, copyText } from "~/kit/toasts"
import { appCan } from "~/live/app-can"
import { stillNamed } from "~/live/dm"
import type { Pending } from "~/live/map"
import { returnUnsent, unsentIn } from "~/live/unsent"
import { ownerOf } from "~/live/unsent-shelf"
import type { Upload } from "~/model"

export type FilesFrom = Pick<ChannelLink, "image" | "fileData">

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

export async function lineToBox(member: StoredMember, id: string, from: BackFrom, why: string): Promise<boolean> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const row = unsentIn(owner).find((p) => p.id === id)
  if (!row) return false
  const { aim, block, text, where } = row
  const key = row.box?.key ?? composerKey(member.code, where, row.inThread)
  const { files, missing } = await filesOf(from.files, row)
  let isTaken = false
  let isLate = false
  const went = await returnUnsent(
    owner,
    id,
    why,
    () => block && takeOutBlock(block.id, member.code),
    async () => {
      isTaken = !(await isBoxEmpty(key))
      if (isTaken || isLate) return "no"
      return (await lineGivenBack(meantBy(row), key, text, files)) ? "saved" : "unsaved"
    }
  )
  isLate = true
  if (isTaken) throw new Error(t("live.unsent.box.in.use"))
  if (went === "kept") {
    arrived(key, id)
    throw new Error(t("live.unsent.not.removed"))
  }
  if (went === "gone") return false
  if (missing) announce(t("live.unsent.files.left.out"), "error")
  if (where.kind === "dm" && aim && !stillNamed(from.state, where.with, aim))
    announce(t("live.unsent.not.theirs", { name: where.with }), "error", {
      label: t("chat.message.copy.text"),
      run: () => void copyText(text),
      lasts: { key: `back:${key}`, until: whileBack(key, id) },
    })
  return true
}

export async function discardLine(member: StoredMember, key: number, from: BackFrom): Promise<void> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const p = unsentIn(owner).find((x) => x.key === key)
  if (!p) return
  const why = p.failed ?? t("chat.message.not.sent")
  if (p.block && !p.lostImages) await lineToBox(member, p.id, from, why)
  else if ((await returnUnsent(owner, p.id, why)) === "kept") throw new Error(t("live.unsent.not.removed"))
}
