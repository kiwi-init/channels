import "~/i18n/en/settings"

import { useEffect, useState } from "react"

import { t } from "~/i18n/i18n"
import { Confirm } from "~/kit/confirm"
import { failedToast, Plain } from "~/kit/failed"
import { haptic } from "~/kit/haptic"
import { dateFormat } from "~/kit/time"
import { announce } from "~/kit/toasts"
import type { OldPrivate } from "~/model"
import { useApp } from "~/nav"
import { row, say, type Acts } from "~/settings/sheet"

type Copy = OldPrivate["copies"][number]

export interface OldPrivateHere {
  held: OldPrivate | null
  asking: boolean
  ask: (on: boolean) => void
  remove: () => void
}

const ASKING = new URLSearchParams(location.search).get("shot") === "settings-old-private"

const oldPrivateCount = (held: OldPrivate): number => held.copies.reduce((n, c) => n + c.messages, 0)

function oldPrivateLine(copy: Copy): string {
  const day = dateFormat({ day: "numeric", month: "short", year: "numeric" })
  const from = copy.first === null ? null : day.format(copy.first)
  const to = copy.last === null ? null : day.format(copy.last)
  const when = from && to && from !== to ? `${from} – ${to}` : from
  return [copy.messages ? t("settings.agents.old.private.count", { count: copy.messages }) : t("settings.agents.old.private.summary"), when].filter(Boolean).join(" · ")
}

export function useOldPrivate(): OldPrivateHere {
  const { app } = useApp()
  const [held, setHeld] = useState<OldPrivate | null>(null)
  const [asking, ask] = useState(ASKING)
  const { oldPrivate, deleteOldPrivate } = app.actions
  useEffect(() => {
    let live = true
    oldPrivate().then(
      (got) => live && setHeld(got),
      () => {
        // the row only shows when there is something to delete; kiwi doctor says why it can't look
      }
    )
    return () => {
      live = false
    }
  }, [oldPrivate])
  const remove = () => {
    if (!held) return
    ask(false)
    haptic("levelChange")
    deleteOldPrivate(held.mark)
      .then(async (gone) => {
        if (!gone) throw new Plain(t("settings.agents.old.private.changed"))
        setHeld(null)
        announce(t("settings.agents.old.private.gone"))
      })
      .catch((err: unknown) => {
        failedToast(t("settings.agents.old.private.failed"), err)
        void oldPrivate().then(setHeld, () => setHeld(null))
      })
  }
  return { held, asking, ask, remove }
}

export function oldPrivateRow({ held, ask }: OldPrivateHere, a: Acts): string {
  if (!held?.copies.length) return ""
  const count = oldPrivateCount(held)
  return row({
    label: t("settings.agents.old.private"),
    hint: count ? say("settings.agents.old.private.hint", { count }) : say("settings.agents.old.private.hint.summary"),
    line: a.act(t("settings.agents.old.private.delete"), () => ask(true)),
  })
}

export function OldPrivateConfirm({ old }: { old: OldPrivateHere }) {
  if (!old.held?.copies.length) return null
  return (
    <Confirm
      open={old.asking}
      title={t("settings.agents.old.private.title")}
      sub={t("settings.agents.old.private.sub")}
      action={t("settings.agents.old.private.confirm")}
      onConfirm={old.remove}
      onClose={() => old.ask(false)}
    >
      <ul className="set-forget-agents">
        {old.held.copies.map((c, i) => (
          <li key={i}>
            <span className="set-forget-names">{c.channel ?? t("settings.agents.old.private.left")}</span>
            <span className="set-forget-in"> {oldPrivateLine(c)}</span>
          </li>
        ))}
      </ul>
    </Confirm>
  )
}
