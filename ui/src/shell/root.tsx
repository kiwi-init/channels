import { Fragment, lazy, memo, Suspense, useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react"

import { useLanguage } from "~/i18n/i18n"
import { watchScrollbar } from "~/kit/scrollbar"
import { isBlueprintKey, toggleBlueprint, useBlueprint } from "~/kit/blueprint-on"
import { Boundary } from "~/kit/boundary"
import { later } from "~/kit/later"
import { Toasts, useToasts } from "~/kit/toasts"
import type { App } from "~/model"
import { ActContext, AppContext, historyButton, historyStep, type Ctx, type Go, type Nav, AccountContext, NamesContext, NavContext, OpenContext, PrefsContext, TilesContext, withoutGone } from "~/nav"
import { keyRan, onCommand } from "~/kit/commands"
import { dialogOpen, mod } from "~/kit/keys"
import { ContextMenus } from "~/kit/menu-open"
import { ImageViews } from "~/chat/image-view"
import "~/styles/palette.css"
import { useLimitHit } from "~/usage/store"
import { applyTheme, colorsOf, usePreview, useSystemDark } from "~/theme/apply"
import { loadRex, useRex } from "~/theme/rex"
import { activeTheme, wantsRex } from "~/theme/themes"
import { closeFocused } from "~/panes/store"
import { closeTopLayer } from "~/v2/dismiss"
import { PALETTE_TOGGLE, V2_PALETTE, v2Wanted } from "~/v2/flag"
import { useSaveOnLeave } from "~/v2/kept-words"
import { useOnePlace } from "~/v2/one-place"
import { useNoMatch } from "~/start/no-match"

const FirstRun = later(() => import("~/start/first-run").then((m) => m.FirstRun))
const EnrollDialog = later(() => import("~/settings/enroll").then((m) => m.EnrollDialog))
const NewRoomDialog = later(() => import("~/shell/new-room").then((m) => m.NewRoomDialog))
const BringBackDialog = later(() => import("~/shell/back-picker").then((m) => m.BringBackDialog))
const Classic = lazy(() => import("~/shell/classic").then((m) => ({ default: m.Classic })))
const V2Shell = later(() => import("~/v2/shell").then((m) => m.V2Shell))
const Blueprint = later(() => import("~/kit/blueprint").then((m) => m.Blueprint))
const LimitDialog = later(() => import("~/usage/limit").then((m) => m.LimitDialog))
const WhatsNewWatch = later(() => import("~/whatsnew/watch").then((m) => m.WhatsNewWatch))

const MenusOnce = memo(ContextMenus)
const ImageViewsOnce = memo(ImageViews)

export type Broken = { channel: boolean; retry: () => void }

type RootProps = { app: App; nav: Nav; go: (go: Go) => void; broken?: Broken }

export function Root(props: RootProps) {
  const { lang } = useLanguage()
  return (
    <Fragment key={lang}>
      <Shown {...props} />
    </Fragment>
  )
}

function useListed(channels: App["channels"], nav: Nav, go: (go: Go) => void): { nav: Nav; go: (go: Go) => void } {
  const among = useRef(channels)
  useLayoutEffect(() => {
    among.current = channels
  }, [channels])
  return {
    nav: useMemo(() => withoutGone(nav, channels), [nav, channels]),
    go: useCallback((g: Go) => go(g.to === "history" ? { ...g, among: among.current } : g), [go]),
  }
}

function Shown({ app, nav: all, go: goAny, broken }: RootProps) {
  const [v2] = useState(v2Wanted)
  const { nav: at, go: goTo } = useListed(app.channels, all, goAny)
  const { nav, go } = useOnePlace(v2, app.channel, at, useSaveOnLeave(v2, at, goTo))
  const missed = useNoMatch()
  const [toasts, toast, dismissToast] = useToasts()
  const ctx = useMemo(() => ({ app, nav, go, toast }), [app, nav, go, toast])
  const latest = useRef(app)
  useLayoutEffect(() => {
    latest.current = app
  }, [app])
  const now = useCallback(() => latest.current, [])
  const act = useMemo(() => ({ actions: app.actions, go, toast, now }), [app.actions, go, toast, now])
  const togglePalette = useCallback(
    () => (v2 ? window.dispatchEvent(new CustomEvent(V2_PALETTE, { detail: PALETTE_TOGGLE })) : go({ to: "dialog", dialog: nav.dialog === "palette" ? null : "palette" })),
    [v2, go, nav.dialog]
  )
  usePaletteKey(togglePalette)
  const sheet = !!nav.modal || (v2 && nav.page === "settings")
  const blueprint = useBlueprint()
  useLayoutEffect(watchScrollbar, [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isBlueprintKey(e)) return
      e.preventDefault()
      toggleBlueprint()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
  useEffect(
    () =>
      onCommand((c) => {
        if (c === "settings") {
          if (!dialogOpen()) go({ to: "settings" })
        } else if (c === "new-channel") {
          if (!dialogOpen()) go({ to: "dialog", dialog: "new-channel" })
        } else if (c === "jump") {
          if (!document.querySelector("dialog[open]")) togglePalette()
        } else if (c === "back" || c === "forward") {
          if (historyFree(sheet)) go({ to: "history", step: c })
        } else if (c === "close-pane" && !(v2 && closeTopLayer()) && !closeFocused()) app.actions.windowControl("close")
      }),
    [v2, go, togglePalette, sheet, app.actions]
  )
  useHistoryKeys(go, sheet)
  useTheme(app, v2)

  if (!app.account || app.signIn?.stage === "sign-in" || (v2 && (app.enrolling || missed)))
    return (
      <Parts ctx={ctx}>
        <ActContext value={act}>
          <Boundary>
            <Suspense fallback={null}>
              <FirstRun />
            </Suspense>
          </Boundary>
          <Toasts toasts={toasts} onDismiss={dismissToast} />
        </ActContext>
      </Parts>
    )

  return (
    <Parts ctx={ctx}>
      <ActContext value={act}>
        {v2 ? (
          <Suspense fallback={null}>
            <V2Shell broken={broken} />
          </Suspense>
        ) : (
          <Suspense fallback={null}>
            <Classic app={app} nav={nav} go={go} broken={broken} />
          </Suspense>
        )}
        {nav.dialog === "new-room" && app.channel && (
          <Suspense fallback={null}>
            <NewRoomDialog channel={app.channel} />
          </Suspense>
        )}
        {nav.dialog === "bring-back" && (
          <Suspense fallback={null}>
            <BringBackDialog />
          </Suspense>
        )}
        {app.account?.enrollAsk && (
          <Suspense fallback={null}>
            <EnrollDialog />
          </Suspense>
        )}
        <MenusOnce />
        <ImageViewsOnce />
        <Toasts toasts={toasts} onDismiss={dismissToast} />
        <LimitWatch />
        <Suspense fallback={null}>
          <WhatsNewWatch />
        </Suspense>
        {(blueprint || import.meta.env.VITE_KIWI_BLUEPRINT === "1") && (
          <Suspense fallback={null}>
            <Blueprint drawn={blueprint} />
          </Suspense>
        )}
      </ActContext>
    </Parts>
  )
}

function Parts({ ctx, children }: { ctx: Ctx; children: ReactNode }) {
  const { app, nav } = ctx
  return (
    <AppContext value={ctx}>
      <NavContext value={nav}>
        <TilesContext value={app.channels}>
          <PrefsContext value={app.prefs}>
            <AccountContext value={app.account}>
              <OpenContext value={app.channel}>
                <NamesContext value={app.channel?.nicknames ?? null}>{children}</NamesContext>
              </OpenContext>
            </AccountContext>
          </PrefsContext>
        </TilesContext>
      </NavContext>
    </AppContext>
  )
}

function LimitWatch() {
  const hit = useLimitHit()
  return hit ? (
    <Suspense fallback={null}>
      <LimitDialog hit={hit} />
    </Suspense>
  ) : null
}

const historyFree = (sheet: boolean): boolean => document.querySelectorAll("dialog[open], [aria-modal='true']:not(dialog)").length <= (sheet ? 1 : 0)

function useHistoryKeys(go: (go: Go) => void, sheet: boolean) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const step = historyStep(e)
      if (!step || e.defaultPrevented || !historyFree(sheet)) return
      e.preventDefault()
      keyRan(step)
      go({ to: "history", step })
    }
    const onButton = (e: MouseEvent) => {
      const step = historyButton(e)
      if (!step) return
      e.preventDefault()
      if (e.type === "mouseup" && historyFree(sheet)) go({ to: "history", step })
    }
    window.addEventListener("keydown", onKey)
    window.addEventListener("mousedown", onButton)
    window.addEventListener("mouseup", onButton)
    return () => {
      window.removeEventListener("keydown", onKey)
      window.removeEventListener("mousedown", onButton)
      window.removeEventListener("mouseup", onButton)
    }
  }, [go, sheet])
}

function usePaletteKey(toggle: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!mod(e) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k" || document.querySelector("dialog[open]")) return
      e.preventDefault()
      keyRan("jump")
      toggle()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [toggle])
}

function useTheme(app: App, v2: boolean) {
  const { theme, reduceMotion, darkTheme, lightTheme, customThemes } = app.prefs
  const systemDark = useSystemDark()
  const preview = usePreview()
  const rex = useRex()
  const wants = wantsRex({ darkTheme, lightTheme, customThemes })
  useEffect(() => {
    if (wants) void loadRex()
  }, [wants])
  const active = useMemo(() => activeTheme({ theme, darkTheme, lightTheme, customThemes }, systemDark, rex), [theme, darkTheme, lightTheme, customThemes, systemDark, rex])
  useLayoutEffect(() => {
    const root = document.documentElement
    if (v2) root.dataset.ui = "v2"
    const apply = () => {
      const mode = preview?.appearance ?? theme
      if (mode === "system") delete root.dataset.theme
      else root.dataset.theme = mode
      applyTheme(v2 ? null : colorsOf(preview ?? active))
      if (reduceMotion) root.dataset.motion = "reduced"
      else delete root.dataset.motion
    }
    if (!v2) return apply()
    const frame = requestAnimationFrame(apply)
    return () => cancelAnimationFrame(frame)
  }, [theme, reduceMotion, active, preview, v2])
}
