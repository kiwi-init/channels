import { useEffect } from "react"

import type { Jump } from "~/chat/search-box"
import { dropMessage, findWanted, specOfWanted, useWantedMessage } from "~/live/open-message"
import type { Channel, Where } from "~/model"
import { sameWhere, useActions, useGo, useNav } from "~/nav"

const asIs = (where: Where): Where => where

export function useWantedJump(channel: Channel | null, jump: Jump | null, setJump: (jump: Jump) => void, placeOf: (where: Where) => Where = asIs): void {
  const nav = useNav()
  const go = useGo()
  const { earlierTo } = useActions()
  const wanted = useWantedMessage()
  const found = findWanted(channel ? wanted : null, channel?.code ?? "", channel?.messages ?? [], channel?.since)
  const target = found.kind === "found" ? found.m : null
  const root = channel ? specOfWanted(wanted, channel.code, (seq) => (channel.specs ?? []).some((s) => s.ask === seq)) : undefined
  const anchor = root === undefined ? target : null
  const atAnchor = !!anchor && nav.tab === "chat" && sameWhere(placeOf(anchor.where), nav.where)
  if (anchor && atAnchor && jump?.m.seq !== anchor.seq) setJump({ m: anchor, terms: [] })
  useEffect(() => {
    if (!wanted || found.kind !== "older" || root !== undefined) return
    void earlierTo(wanted.code, wanted.seq).then((held) => {
      if (!held) dropMessage(wanted)
    })
  }, [wanted, found.kind, earlierTo, root])
  useEffect(() => {
    if (!wanted) return
    if (root !== undefined) {
      go({ to: "spec", ask: root, part: "spec" })
      return dropMessage(wanted)
    }
    if (found.kind === "missing") return dropMessage(wanted)
    if (!anchor) return
    if (!atAnchor) return go({ to: "where", where: anchor.where, replace: true })
    if (jump?.m.seq !== anchor.seq) return
    dropMessage(wanted)
  }, [wanted, found.kind, anchor, root, atAnchor, jump, go])
}
