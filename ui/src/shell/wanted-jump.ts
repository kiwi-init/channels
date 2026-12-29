import "~/i18n/en/live"
import { useEffect } from "react"

import { taskId } from "@kiwi/core/state.ts"

import type { Jump } from "~/chat/search-box"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { dropMessage, dropTask, findWanted, findWantedTask, specOfWanted, useWantedMessage, useWantedTask, type Wanted } from "~/live/open-message"
import type { Channel, Where } from "~/model"
import { sameWhere, useActions, useGo, useNav } from "~/nav"

const LINK_WAIT_MS = 5_000

const asIs = (where: Where): Where => where

function dropMissing(wanted: Wanted): void {
  if (wanted.told) announce(t("live.open.no.message", { n: String(wanted.seq) }))
  dropMessage(wanted)
}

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
      if (!held) dropMissing(wanted)
    })
  }, [wanted, found.kind, earlierTo, root])
  useEffect(() => {
    if (!wanted) return
    if (root !== undefined) {
      go({ to: "spec", ask: root, part: "spec" })
      return dropMessage(wanted)
    }
    if (found.kind === "missing") return dropMissing(wanted)
    if (!anchor) return
    if (!atAnchor) return go({ to: "where", where: anchor.where, replace: true })
    if (jump?.m.seq !== anchor.seq) return
    dropMessage(wanted)
  }, [wanted, found.kind, anchor, root, atAnchor, jump, go])
  const unreached = !!wanted?.told && found.kind === "waiting" && root === undefined && !!channel && !channel.loading && channel.connection === "live"
  useEffect(() => {
    if (!wanted || !unreached) return
    const timer = setTimeout(() => dropMissing(wanted), LINK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [wanted, unreached])
  const wantedTask = useWantedTask()
  const foundTask = channel ? findWantedTask(wantedTask, channel.code, channel.tasks, !!channel.loading) : "none"
  useEffect(() => {
    if (!wantedTask || foundTask === "none" || foundTask === "waiting") return
    if (foundTask === "found") go({ to: "panel", panel: { kind: "task", task: wantedTask.task } })
    else announce(t("live.open.no.task", { id: taskId(wantedTask.task) }))
    dropTask(wantedTask)
  }, [wantedTask, foundTask, go])
}
