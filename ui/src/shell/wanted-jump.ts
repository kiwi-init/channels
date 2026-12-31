import "~/i18n/en/live-view"
import "~/i18n/en/live"
import { useEffect, useEffectEvent, useMemo } from "react"

import { taskId } from "@kiwi/core/state.ts"

import type { Jump } from "~/chat/search-box"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { dropMessage, dropTask, findWanted, findWantedTask, specOfWanted, useWantedMessage, useWantedTask, type Wanted, type WantedTask } from "~/live/open-message"
import type { Channel, Message, Where } from "~/model"
import { sameWhere, useActions, useGo, useNav } from "~/nav"

const LINK_WAIT_MS = 5_000

const asIs = (m: Pick<Message, "where" | "aside">): Where => m.where

function dropMissing(wanted: Wanted, far = false): void {
  if (wanted.told) announce(t(far ? "live.open.far.message" : "live.open.no.message", { n: String(wanted.seq) }))
  dropMessage(wanted)
}

function dropMissingTask(wanted: WantedTask): void {
  announce(t("live.open.no.task", { id: taskId(wanted.task) }))
  dropTask(wanted)
}

export function useWantedJump(channel: Channel | null, jump: Jump | null, setJump: (jump: Jump) => void, placeOf: typeof asIs = asIs): Jump | null {
  const nav = useNav()
  const go = useGo()
  const { earlierTo } = useActions()
  const wanted = useWantedMessage()
  const found = findWanted(channel ? wanted : null, channel?.code ?? "", channel?.messages ?? [], channel?.since)
  const target = found.kind === "found" ? found.m : null
  const root = channel ? specOfWanted(wanted, channel.code, (seq) => (channel.specs ?? []).some((s) => s.ask === seq)) : undefined
  const anchor = root === undefined ? target : null
  const atAnchor = !!anchor && nav.tab === "chat" && sameWhere(placeOf(anchor), nav.where)
  const jumpSeq = jump?.m.seq
  const pending = useMemo<Jump | null>(() => (anchor && atAnchor && jumpSeq !== anchor.seq ? { m: anchor, terms: [] } : null), [anchor, atAnchor, jumpSeq])
  const activeJump = pending ?? jump
  const place = useEffectEvent((m: Pick<Message, "where" | "aside">) => placeOf(m))
  const applyJump = useEffectEvent((next: Jump) => setJump(next))
  useEffect(() => {
    if (pending) applyJump(pending)
  }, [pending])
  useEffect(() => {
    if (!wanted || found.kind !== "older" || root !== undefined) return
    void earlierTo(wanted.code, wanted.seq).then((held) => {
      if (!held) dropMissing(wanted, true)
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
    if (!atAnchor) return go({ to: "where", where: place(anchor), replace: true })
    if (jump?.m.seq !== anchor.seq) return
    dropMessage(wanted)
  }, [wanted, found.kind, anchor, root, atAnchor, jump, go])
  const live = !!channel && !channel.loading && channel.connection === "live"
  const unreached = !!wanted?.told && found.kind === "waiting" && root === undefined && live
  useEffect(() => {
    if (!wanted || !unreached) return
    const timer = setTimeout(() => dropMissing(wanted), LINK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [wanted, unreached])
  const wantedTask = useWantedTask()
  const foundTask = channel ? findWantedTask(wantedTask, channel) : "none"
  useEffect(() => {
    if (!wantedTask || foundTask === "none" || foundTask === "waiting") return
    if (foundTask === "missing") return dropMissingTask(wantedTask)
    go({ to: "panel", panel: { kind: "task", task: wantedTask.task } })
    dropTask(wantedTask)
  }, [wantedTask, foundTask, go])
  const taskUnreached = foundTask === "waiting" && live
  useEffect(() => {
    if (!wantedTask || !taskUnreached) return
    const timer = setTimeout(() => dropMissingTask(wantedTask), LINK_WAIT_MS)
    return () => clearTimeout(timer)
  }, [wantedTask, taskUnreached])
  return activeJump
}
