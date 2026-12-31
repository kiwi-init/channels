import "~/i18n/en/shell-view"
import "~/i18n/en/kit-view"
import { memo, Suspense, type ReactNode } from "react"

import { t } from "~/i18n/i18n"
import { Boundary, Crashed } from "~/kit/boundary"
import { later } from "~/kit/later"
import type { App } from "~/model"
import type { Go, Nav } from "~/nav"
import { Palette } from "~/palette/palette"
import { Content } from "~/shell/content"
import { opening } from "~/shell/opening"
import type { Broken } from "~/shell/root"

const Settings = later(() => import("~/settings/settings").then((m) => m.Settings))
const Gone = later(() => import("~/start/gone").then((m) => m.Gone))
const NewChannelDialog = later(() => import("~/start/new-channel").then((m) => m.NewChannelDialog))
const JoinDialog = later(() => import("~/start/join").then((m) => m.JoinDialog))
const Welcome = later(() => import("~/start/welcome").then((m) => m.Welcome))
const Waiting = later(() => import("~/start/waiting").then((m) => m.Waiting))
const Frame = later(() => import("~/shell/frame").then((m) => m.Frame))
const Rail = later(() => import("~/shell/rail").then((m) => m.Rail))
const ChannelScreen = later(() => import("~/shell/channel").then((m) => m.ChannelScreen))
const AppSide = later(() => import("~/shell/app-side").then((m) => m.AppSide))

const RailOnce = memo(Rail)
const PaletteOnce = memo(Palette)
const ScreenOnce = memo(ChannelScreen)

const inContent = (crashed: ReactNode) => <Content>{crashed}</Content>

export function Classic({ app, nav, go, broken }: { app: App; nav: Nav; go: (go: Go) => void; broken?: Broken }) {
  return (
    <>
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
      {nav.dialog === "new-channel" && (
        <Suspense fallback={null}>
          <NewChannelDialog />
        </Suspense>
      )}
      {nav.dialog === "join" && (
        <Suspense fallback={null}>
          <JoinDialog />
        </Suspense>
      )}
      <PaletteOnce />
    </>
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
