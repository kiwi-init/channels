import { Fragment, memo, Suspense, useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react"

import { t, useLanguage } from "~/i18n/i18n"
import { watchScrollbar } from "~/kit/scrollbar"
import { isBlueprintKey, toggleBlueprint, useBlueprint } from "~/kit/blueprint-on"
import { Boundary, Crashed } from "~/kit/boundary"
import { later } from "~/kit/later"
import { Toasts, useToasts } from "~/kit/toasts"
import type { App } from "~/model"
import { ActContext, AppContext, historyButton, historyStep, type Ctx, type Go, type Nav, AccountContext, NamesContext, NavContext, OpenContext, PrefsContext, TilesContext, withoutGone } from "~/nav"
import { keyRan, onCommand } from "~/kit/commands"
import { dialogOpen, mod } from "~/kit/keys"
import { ContextMenus } from "~/kit/menu-open"
import { ImageViews } from "~/chat/image-view"
import "~/styles/palette.css"
import { Content } from "~/shell/content"
import { opening } from "~/shell/opening"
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

const Settings = later(() => import("~/settings/settings").then((m) => m.Settings))
const FirstRun = later(() => import("~/start/first-run").then((m) => m.FirstRun))
const Gone = later(() => import("~/start/gone").then((m) => m.Gone))
const NewChannelDialog = later(() => import("~/start/new-channel").then((m) => m.NewChannelDialog))
const EnrollDialog = later(() => import("~/settings/enroll").then((m) => m.EnrollDialog))
const JoinDialog = later(() => import("~/start/join").then((m) => m.JoinDialog))
const NewRoomDialog = later(() => import("~/shell/new-room").then((m) => m.NewRoomDialog))
const BringBackDialog = later(() => import("~/shell/back-picker").then((m) => m.BringBackDialog))
const Palette = later(() => import("~/palette/palette").then((m) => m.Palette))
const Welcome = later(() => import("~/start/welcome").then((m) => m.Welcome))
const Waiting = later(() => import("~/start/waiting").then((m) => m.Waiting))
const Frame = later(() => import("~/shell/frame").then((m) => m.Frame))
const Rail = later(() => import("~/shell/rail").then((m) => m.Rail))
const ChannelScreen = later(() => import("~/shell/channel").then((m) => m.ChannelScreen))
const V2Shell = later(() => import("~/v2/shell").then((m) => m.V2Shell))
const AppSide = later(() => import("~/shell/app-side").then((m) => m.AppSide))
const Blueprint = later(() => import("~/kit/blueprint").then((m) => m.Blueprint))
const LimitDialog = later(() => import("~/usage/limit").then((m) => m.LimitDialog))
const WhatsNewWatch = later(() => import("~/whatsnew/watch").then((m) => m.WhatsNewWatch))

const RailOnce = memo(Rail)
const PaletteOnce = memo(Palette)
const MenusOnce = memo(ContextMenus)
const ImageViewsOnce = memo(ImageViews)
const ScreenOnce = memo(ChannelScreen)

export type Broken = { channel: boolean; retry: () => void }

type RootProps = { app: App; nav: Nav; go: (go: Go) => void; broken?: Broken }

const inContent = (crashed: ReactNode) => <Content>{crashed}</Content>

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
          <div className="app">
            <Suspense fallback={null}>
              <RailOnce />
            </Suspense>
            <Boundary frame={inContent} resetKey={nav.page === "settings" ? "settings" : app.channel?.code}>
              {nav.page === "settings" ? (
                <Suspense fallback={null}>
                  <Settings />
                </Suspense>
              ) : broken ? (
                <Plain title={app.channel?.title}>
                  <Crashed title={t(broken.channel ? "kit.boundary.channel.title" : "kit.boundary.view.title")} sub={t("kit.boundary.retry.sub")}>
                    <button type="button" className="btn is-primary" onClick={broken.retry}>
                      {t("kit.boundary.retry")}
                    </button>
                    {broken.channel && (
                      <button type="button" className="btn" onClick={() => go({ to: "home" })}>
                        {t("kit.boundary.home")}
                      </button>
                    )}
                  </Crashed>
                </Plain>
              ) : app.channel?.waiting ? (
                <Plain title={app.channel.title}>
                  <Suspense fallback={null}>
                    <Waiting key={app.channel.code} channel={app.channel} />
                  </Suspense>
                </Plain>
              ) : app.channel ? (
                <Suspense fallback={null}>
                  <ScreenOnce key={app.channel.code} channel={app.channel} />
                </Suspense>
              ) : opening(app, nav) ? (
                <Plain bare />
              ) : (
                <Plain title={app.gone ? app.gone.title : t("shell.rail.home")}>
                  <Suspense fallback={null}>{app.gone ? <Gone gone={app.gone} /> : <Welcome />}</Suspense>
                </Plain>
              )}
            </Boundary>
          </div>
        )}
        {nav.dialog === "new-channel" && !v2 && (
          <Suspense fallback={null}>
            <NewChannelDialog />
          </Suspense>
        )}
        {nav.dialog === "new-room" && app.channel && (
          <Suspense fallback={null}>
            <NewRoomDialog channel={app.channel} />
          </Suspense>
        )}
        {nav.dialog === "join" && !v2 && (
          <Suspense fallback={null}>
            <JoinDialog />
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
        {!v2 && (
          <Suspense fallback={null}>
            <PaletteOnce />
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

function Plain({ title, bare, children }: { title?: string; bare?: boolean; children?: ReactNode }) {
  const empty = <div className="side" />
  return (
    <Suspense fallback={null}>
      <Frame
        title={title}
        side={
          bare ? (
            empty
          ) : (
            <Suspense fallback={empty}>
              <AppSide />
            </Suspense>
          )
        }
      >
        <Content>{children}</Content>
      </Frame>
    </Suspense>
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
