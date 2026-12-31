import { useEffect } from "react"

import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import { onlyAgainByHand, unsentIn } from "~/live/unsent"
import { ownerOf } from "~/live/unsent-shelf"

type LineBack = typeof import("~/live/line-back")

const load = (failed: string): Promise<LineBack> =>
  import("~/live/line-back").catch((cause: unknown) => {
    throw new Error(failed, { cause })
  })

export async function lineToBox(...args: Parameters<LineBack["lineToBox"]>): Promise<boolean> {
  const [member, id, , why] = args
  onlyAgainByHand(ownerOf(member.access.roomId, member.identity.pk), id, why)
  return (await load(why)).lineToBox(...args)
}

export async function discardLine(...args: Parameters<LineBack["discardLine"]>): Promise<void> {
  const [member, key] = args
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const p = unsentIn(owner).find((x) => x.key === key)
  if (!p) return
  onlyAgainByHand(owner, p.id, p.failed ?? t("chat.message.not.sent"))
  return (await load(t("live.unsent.not.removed"))).discardLine(...args)
}

export function useBackToBox(pending: readonly Pending[]): void {
  const isRed = pending.some((p) => p.failed !== undefined)
  useEffect(() => {
    if (!isRed) return
    load("").catch(() => {
      // The press loads it again and says so when it can't.
    })
  }, [isRed])
}
