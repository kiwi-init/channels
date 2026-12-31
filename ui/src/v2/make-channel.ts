import "~/i18n/en/v2"
import { useLayoutEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { relayName } from "~/kit/host-of"
import { useStillHere } from "~/kit/still-here"
import { announce } from "~/kit/toasts"
import type { Actions, App } from "~/model"
import { plainWhy } from "~/v2/why"

export interface Half {
  at: "waiting" | "missing" | "made"
  code: string
  relay: string
}

type Kept = { channels: App["channels"]; unmade?: App["unmade"] }

export function halfMade(app: Kept, title: string, seen: Half | null): Half | null {
  if (!title) return null
  if (seen && app.channels.some((c) => c.code === seen.code && c.state === "member" && c.title === title)) return { ...seen, at: "made" }
  const named = app.unmade?.filter((c) => c.here && c.title === title) ?? []
  const waiting = named.filter((c) => c.unanswered)
  const next = waiting.find((c) => c.code === seen?.code) ?? waiting[0]
  if (next) return { at: "waiting", code: next.code, relay: relayName(next.relay) }
  return seen && named.some((c) => c.code === seen.code) ? { ...seen, at: "missing" } : null
}

export interface Making {
  title: string
  picks: string
  ready: boolean
  app: Kept
  actions: Pick<Actions, "newChannel" | "finishCreating">
  enter: (code: string) => void
}

export function useMaking({ title, picks, ready, app, actions, enter }: Making) {
  const [busy, setBusy] = useState<"making" | "finishing" | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [seen, setSeen] = useState<Half | null>(null)
  const [asked, setAsked] = useState<{ code: string; edits: number } | null>(null)
  const form = JSON.stringify([title, picks])
  const [typed, setTyped] = useState({ form, edits: 0 })
  if (typed.form !== form) setTyped({ form, edits: typed.edits + 1 })
  const { edits } = typed
  const latest = useRef(edits)
  useLayoutEffect(() => {
    latest.current = edits
  }, [edits])
  const here = useStillHere()
  const half = halfMade(app, title, seen)
  if (half?.at === "waiting" && half.code !== seen?.code) setSeen(half)
  const offered = half && half.at !== "missing" ? half : null

  const create = async () => {
    if (!ready || busy) return
    setFailed(null)
    setAsked(null)
    setBusy("making")
    try {
      enter(await actions.newChannel(title))
    } catch (err) {
      if (!here.current) return announce(t("v2.new.not.made", { name: title, why: plainWhy(err) }), "error")
      setBusy(null)
      setFailed(plainWhy(err))
    }
  }
  const finish = async (code: string) => {
    setFailed(null)
    setBusy("finishing")
    const made = await actions.finishCreating(code)
    if (!here.current) return
    setBusy(null)
    if (latest.current !== edits) return
    if (made) return enter(code)
    setAsked({ code, edits })
  }
  const submit = async () => {
    if (!ready || busy) return
    if (!offered) return create()
    if (offered.at === "waiting") return finish(offered.code)
    enter(offered.code)
  }
  return { busy, failed, half, offered, asked: !!half && asked?.code === half.code && asked.edits === edits, create, submit, here }
}
