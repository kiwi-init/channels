import { useEffect } from "react"

import type { Placed } from "~/chat/drafts"
import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import { onlyAgainByHand, onRecord, unsentIn } from "~/live/unsent"
import { ownerOf, type Owner } from "~/live/unsent-shelf"

type LineBack = typeof import("~/live/line-back")

const load = (failed: string): Promise<LineBack> =>
  import("~/live/line-back").catch((cause: unknown) => {
    throw new Error(failed, { cause })
  })

async function marked(owner: Owner, id: string, why: string): Promise<void> {
  if (!(await onlyAgainByHand(owner, id, why))) throw new Error(t("live.unsent.not.removed"))
}

export async function lineToBox(...args: Parameters<LineBack["lineToBox"]>): Promise<boolean> {
  const [member, id, , why] = args
  await marked(ownerOf(member.access.roomId, member.identity.pk), id, why)
  return (await load(why)).lineToBox(...args)
}

export async function refusedBack(...args: Parameters<LineBack["refusedBack"]>): Promise<Placed | null> {
  const [member, id, , why] = args
  try {
    await marked(ownerOf(member.access.roomId, member.identity.pk), id, why)
    return await (await load(why)).refusedBack(...args)
  } catch {
    // The disk refused the note or the part didn't load: the line stays red, with both of its buttons.
    return null
  }
}

export async function discardLine(...args: Parameters<LineBack["discardLine"]>): Promise<void> {
  const [member, key] = args
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const p = unsentIn(owner).find((x) => x.key === key)
  if (!p) return
  await marked(owner, p.id, p.failed ?? t("chat.message.not.sent"))
  return (await load(t("live.unsent.not.removed"))).discardLine(...args)
}

async function loadEarly(owner: Owner, red: readonly string[]): Promise<void> {
  const written = await Promise.all(red.map((id) => onRecord(owner, id)))
  if (written.every(Boolean)) await load("")
}

export function useBackToBox(owner: Owner, pending: readonly Pending[]): void {
  const red = pending.flatMap((p) => (p.failed === undefined ? [] : [p.id])).join(" ")
  useEffect(() => {
    if (!red) return
    loadEarly(owner, red.split(" ")).catch(() => {
      // The press loads it again and says so when it can't.
    })
  }, [owner, red])
}
