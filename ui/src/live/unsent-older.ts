import { blobId } from "@kiwi/core/crypto.ts"

import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import { changeUnsent, holds, nextUnsentKey, onRecord } from "~/live/unsent"
import { isOver, kept } from "~/live/unsent-exit"
import { isOldRow, type Owner } from "~/live/unsent-shelf"

export async function takeOldRows(room: string, owner: Owner, joined: number, left: readonly unknown[]): Promise<void> {
  const { old } = kept
  const before = left.filter((p) => isOldRow(p) && (p.first ?? p.at) < joined)
  const rows = await Promise.all(
    left
      .filter(isOldRow)
      .filter((p) => !before.includes(p))
      .map(async (p): Promise<Pending> => {
        const id = p.id ?? (await blobId(new TextEncoder().encode(JSON.stringify([room, p]))))
        return { ...p, id, key: nextUnsentKey(), failed: p.failed ?? t("chat.message.not.sent"), byHand: true }
      })
  )
  if (old.get(room) !== left) return
  const theirs = rows.filter((p) => !isOver(owner, p.at))
  changeUnsent(owner, (now) => [...theirs, ...now.filter((p) => !theirs.some((x) => x.id === p.id))])
  const saved = await Promise.all(theirs.map(async (p) => (await onRecord(owner, p.id)) || !holds(owner, p.id)))
  if (!saved.every(Boolean) || old.get(room) !== left) return
  if (before.length) old.set(room, before)
  else old.delete(room)
  old.save()
}
