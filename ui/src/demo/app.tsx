import { useCallback, useEffect, useMemo, useState } from "react"

import { DEMO_PREFS } from "~/demo/data"
import { DEMO_HANDLES, navWithDemoHandles, renamedAgents, withDemoHandles } from "~/demo/handles"
import { useDemo } from "~/demo/provider"
import { pressCopyOnceReady, refuseCopies } from "~/demo/copy-refused"
import { DEMO_FROZEN, SHOTS } from "~/demo/shots"
import { keepColumn } from "~/v2/column"
import { runCommand } from "~/kit/commands"
import { SceneFrozen } from "~/meadow/settle"
import { seedStash } from "~/demo/stash-lines"
import { seedThreadDoc } from "~/demo/thread-doc"
import { docThread } from "@kiwi/core/doc/threads.ts"
import type { Prefs } from "~/model"
import { navigate, startNav, useKeepPlace, type Go, type Nav } from "~/nav"
import { Root } from "~/shell/root"
import { hashTarget } from "~/live/links"
import { openFromNote } from "~/live/open-message"
import { parseHash } from "@kiwi/channel/hash.ts"
import { uiBooted } from "@kiwi/app/ui-boot.ts"

seedStash()
const params = new URLSearchParams(location.search)
const shot = SHOTS[params.get("shot") ?? ""] ?? SHOTS.channel
const theme = params.get("theme")
const look: Partial<Prefs> = { ...shot?.prefs, ...(theme === "light" || theme === "dark" ? { theme } : {}) }

export const demoPrefs: Prefs = { ...DEMO_PREFS, ...look }

const seeded = shot?.nav?.where
if (shot?.docs !== undefined && shot.channel && seeded && seeded.kind !== "dm" && seeded.kind !== "theirs") seedThreadDoc(shot.channel, docThread(seeded), shot.docs, shot.streams)

if (shot?.rail) keepColumn({ icons: true, width: 0 })
if (shot?.wm) document.documentElement.dataset["wm"] = shot.wm
if (shot?.copyRefused) refuseCopies()

const SWITCH_AFTER_MS = 400

function threadAt(param: string | null): { seq: number; focus: number } | null {
  const found = /^(\d{1,9}):(\d{1,9})$/.exec(param ?? "")
  return found ? { seq: Number(found[1]), focus: Number(found[2]) } : null
}

const switchTo = threadAt(params.get("switch"))

export function DemoApp() {
  const [nav, setNav] = useState<Nav>(() => ({ ...(shot?.channel ? navigate(startNav(null), { to: "channel", code: shot.channel }) : startNav(null)), ...shot?.nav }))
  const app = useDemo(shot?.scenario ?? "full", nav.channel, look, shot?.usage)
  const go = useCallback((g: Go) => setNav((n) => navigate(n, g)), [])
  const [mended, setMended] = useState(false)
  useEffect(uiBooted, [])
  useEffect(() => (shot?.copyRefused ? pressCopyOnceReady() : undefined), [])
  useKeepPlace(nav)
  useEffect(() => {
    const closeCommand = () => runCommand("close-pane")
    window.addEventListener("demo:close-command", closeCommand)
    return () => window.removeEventListener("demo:close-command", closeCommand)
  }, [])
  useEffect(() => {
    const link = (e: Event) => {
      if (e instanceof CustomEvent && typeof e.detail === "string") go({ to: "invite", code: e.detail })
    }
    window.addEventListener("demo:invite-link", link)
    return () => window.removeEventListener("demo:invite-link", link)
  }, [go])
  useEffect(() => {
    const fromHash = () => {
      const { hash, seq } = hashTarget(location.hash)
      const { code } = parseHash(hash)
      if (!code || !seq) return
      history.replaceState(null, "", `${location.pathname}${location.search}`)
      openFromNote(code, seq, (c) => go({ to: "channel", code: c, jump: true }))
    }
    window.addEventListener("hashchange", fromHash)
    return () => window.removeEventListener("hashchange", fromHash)
  }, [go])
  useEffect(() => {
    if (!switchTo) return
    const timer = setTimeout(() => go({ to: "panel", panel: { kind: "thread", ...switchTo } }), SWITCH_AFTER_MS)
    return () => clearTimeout(timer)
  }, [go])
  const shown = useMemo(() => (DEMO_HANDLES ? withDemoHandles(app) : app), [app])
  useEffect(() => {
    if (DEMO_HANDLES) document.documentElement.dataset.demoHandles = String(renamedAgents(shown))
  }, [shown])
  const inChannel = !!nav.channel
  const broken = useMemo(() => (shot?.broken && !mended ? { channel: inChannel, retry: () => setMended(true) } : undefined), [inChannel, mended])
  return (
    <SceneFrozen value={DEMO_FROZEN}>
      <Root app={shown} nav={DEMO_HANDLES ? navWithDemoHandles(nav, app) : nav} go={go} broken={broken} />
    </SceneFrozen>
  )
}
