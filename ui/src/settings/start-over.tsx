import "~/i18n/en/settings"

import { useState, type ReactNode } from "react"

import type { StartOverView } from "../../../desktop/src/bridge.ts"
import { t } from "~/i18n/i18n"
import { dateFormat } from "~/kit/time"
import { useApp } from "~/nav"
import { Confirm } from "~/settings/controls"
import { join, note, say, type Acts } from "~/settings/sheet"

type Asking = "account" | "start" | "cancel" | "leave"

const moment = (at: number): string => dateFormat({ month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at)

function said(start: StartOverView): string {
  if (start.kind === "asked")
    return [say("settings.start.asked", { device: start.label, day: moment(start.at), when: moment(start.ends) }), start.can ? "" : say("settings.start.asked.lapsed")].filter(Boolean).join(" ")
  if (start.kind === "elsewhere") return say("settings.start.elsewhere", { login: start.login })
  if (start.kind === "waiting") return start.mine ? say("settings.start.waiting", { when: moment(start.ends) }) : say("settings.start.waiting.other", { device: start.label, when: moment(start.ends) })
  if (!start.can) return say("settings.start.blocked.known")
  return [start.cancelled ? say("settings.start.cancelled") : "", say("settings.start.blocked")].filter(Boolean).join(" ")
}

function offered(start: StartOverView, a: Acts, ask: (what: Asking) => void): string[] {
  const other = a.act(t("settings.start.account"), () => ask("account"))
  const cancel = a.act(t("settings.start.cancel"), () => ask("cancel"))
  if (start.kind === "asked") return start.can ? [cancel] : []
  if (start.kind === "elsewhere") return [a.act(t("settings.sections.sign.out"), () => ask("leave"))]
  if (start.kind === "waiting") return start.mine ? [cancel] : [other]
  return start.can ? [other, a.act(t("settings.start.over"), () => ask("start"))] : [other]
}

export function useStartOver(): { md: (a: Acts) => string; dialogs: ReactNode } {
  const { app } = useApp()
  const { actions } = app
  const [asking, setAsking] = useState<{ what: Asking; id: string | null } | null>(null)
  const start = app.account?.startOver
  const id = start && "id" in start ? start.id : null
  const open = (what: Asking): boolean => !!start && asking?.what === what && asking.id === id
  const close = () => setAsking(null)
  const then = (run: () => void) => () => {
    close()
    run()
  }
  return {
    md: (a) => (start ? join([note(said(start)), offered(start, a, (what) => setAsking({ what, id })).join(" ")]) : ""),
    dialogs: (
      <>
        <Confirm
          open={open("account")}
          title={t("settings.start.account.title")}
          sub={t("settings.start.account.sub")}
          action={t("settings.start.account.go")}
          onClose={close}
          onConfirm={then(actions.signOut)}
        />
        <Confirm
          open={open("leave")}
          title={t("settings.sections.sign.out.title")}
          sub={t("settings.sections.sign.out.sub")}
          action={t("settings.sections.sign.out")}
          onClose={close}
          onConfirm={then(actions.signOut)}
        />
        <Confirm
          open={open("start")}
          title={t("settings.start.over.title")}
          sub={t("settings.start.over.sub")}
          action={t("settings.start.over.go")}
          onClose={close}
          onConfirm={then(actions.startOver)}
        />
        <Confirm
          open={open("cancel")}
          title={t("settings.start.cancel.title")}
          sub={t("settings.start.cancel.sub")}
          action={t("settings.start.cancel")}
          keep={t("settings.start.cancel.keep")}
          onClose={close}
          onConfirm={then(() => {
            if (id) actions.cancelStartOver(id)
          })}
        />
      </>
    ),
  }
}
