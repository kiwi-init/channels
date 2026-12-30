import type { StoredMember } from "@kiwi/channel/store.ts"
import type { SendOptions } from "@kiwi/core/client.ts"

import { giveBackBlock } from "~/chat/doc/give-back"
import { backWords, composerKey, giveBack } from "~/chat/drafts"
import { stashText } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import type { Pending } from "~/live/map"
import { refusal } from "~/live/refused"
import { changeUnsent, onRecord, ownMedia, returnUnsent, unsentIn } from "~/live/unsent"
import { hasLeft } from "~/live/unsent-exit"
import { ownerOf } from "~/live/unsent-shelf"
import type { SendExtras } from "~/model"

export const inRoom = (room: string, id: string, opts: SendExtras): SendOptions => {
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

interface Way {
  held: boolean
  blockBack: boolean
  send: (stillGoes: () => void) => Promise<number>
  refused: (words: string) => string
  failed: (err: unknown) => void
}

export async function overRelay(member: StoredMember, row: Pending, way: Way): Promise<number> {
  const owner = ownerOf(member.access.roomId, member.identity.pk)
  const { id, block, images = [] } = row
  const here = (): boolean => !hasLeft(owner, member.at) && unsentIn(owner).some((p) => p.id === id && !p.byHand)
  const stillGoes = (): void => {
    if (!here()) throw new Error(t("live.channel.message.gone"))
  }
  const change = (part: Partial<Pending>): void => void changeUnsent(owner, (list) => list.map((p) => (p.id === id ? { ...p, ...part } : p)))
  await onRecord(owner, id)
  stillGoes()
  try {
    const seq = await way.send(stillGoes)
    change({ seq })
    return seq
  } catch (err) {
    if (!here()) throw new Error(t("live.channel.message.gone"), { cause: err })
    const why = refusal(err)
    if (why === null) {
      way.failed(err)
      change({ failed: err instanceof Error ? err.message : String(err) })
      throw err
    }
    if (block) announce(way.refused(t("live.channel.not.sent", { why })), "error")
    if (way.held) throw err
    const back = await returnUnsent(owner, id, why, () => {
      if (!block) announce(way.refused(backWords(why, giveBack(composerKey(member.code, row.where, row.inThread), row.text, images, stashText), images.length)), "error")
      else if (way.blockBack) giveBackBlock(block.id, member.code)
    })
    if (back !== "returned") throw new Error(why, { cause: err })
    throw err
  }
}
