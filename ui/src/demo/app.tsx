import { useCallback, useEffect, useMemo, useState } from "react"

import { rememberOnboarded } from "~/start/onboarded"
import { DEMO_PREFS } from "~/demo/data"
import { DEMO_HANDLES, navWithDemoHandles, renamedAgents, withDemoHandles } from "~/demo/handles"
import { useDemo } from "~/demo/provider"
import { pressCopyOnceReady, refuseCopies } from "~/demo/copy-refused"
import { demoAgents, demoStarting } from "~/demo/agents"
import { demoTerminal } from "~/demo/terminal"
import { showDoc } from "~/panes/ops"
import { layoutOf, setLayout, type Node } from "~/panes/store"
import { DEMO_FROZEN, SHOTS } from "~/demo/shots"
import { SceneFrozen } from "~/meadow/settle"
import { seedThreadDoc } from "~/demo/thread-doc"
import { docThread } from "@kiwi/core/doc/threads.ts"
import type { Prefs } from "~/model"
import { navigate, startNav, useKeepPlace, type Go, type Nav } from "~/nav"
import { Root } from "~/shell/root"
import { keepTab } from "~/tasks/track-tab"
import { hashTarget } from "~/live/links"
import { openFromNote } from "~/live/open-message"
import { parseHash } from "@kiwi/channel/hash.ts"
import { uiBooted } from "@kiwi/app/ui-boot.ts"

const params = new URLSearchParams(location.search)
const shot = SHOTS[params.get("shot") ?? ""] ?? SHOTS.channel
const theme = params.get("theme")
const look: Partial<Prefs> = { ...shot?.prefs, ...(theme === "light" || theme === "dark" ? { theme } : {}) }

export const demoPrefs: Prefs = { ...DEMO_PREFS, ...look }

const seeded = shot?.nav?.where
if (shot?.docs !== undefined && shot.channel && seeded && seeded.kind !== "dm" && seeded.kind !== "theirs") seedThreadDoc(shot.channel, docThread(seeded), shot.docs, shot.streams)

if (!shot?.onboarding) rememberOnboarded(false)
keepTab(shot?.track ?? "now")
if (shot?.wm) document.documentElement.dataset["wm"] = shot.wm
if (shot?.copyRefused) refuseCopies()
if (shot?.terminal || shot?.agents) demoTerminal()
if (shot?.agents) demoAgents()
if (shot?.starting && shot.channel) demoStarting(shot.channel)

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
  useEffect(() => {
    const code = shot?.terminal ? shot.channel : null
    if (!code) return
    const wider = (node: Node): Node => {
      if (node.kind === "leaf") return node
      const holds = [node.a, node.b].some((n) => n.kind === "leaf" && n.doc?.kind === "terminal")
      return { ...node, ...(holds ? { ratio: 0.25 } : {}), a: wider(node.a), b: wider(node.b) }
    }
    const timer = setTimeout(() => {
      showDoc(code, null, { kind: "terminal", pane: "%1", agent: "win" }, false)
      const layout = layoutOf(code)
      setLayout(code, { ...layout, root: wider(layout.root) })
    }, SWITCH_AFTER_MS)
    return () => clearTimeout(timer)
  }, [])
  useKeepPlace(nav)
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
