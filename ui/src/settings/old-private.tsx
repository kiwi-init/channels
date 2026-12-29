import "~/i18n/en/settings"

import { useEffect, useState } from "react"

import { t } from "~/i18n/i18n"
import { Confirm } from "~/kit/confirm"
import { haptic } from "~/kit/haptic"
import { dateFormat } from "~/kit/time"
import { announce } from "~/kit/toasts"
import type { Key } from "~/i18n/en"
import type { OldPrivate, OldPrivateCopy, OldPrivateGone } from "~/model"
import { useApp } from "~/nav"
import { row, say, type Acts } from "~/settings/sheet"

export interface OldPrivateHere {
  held: OldPrivate | null
  asking: boolean
  ask: (on: boolean) => void
  remove: () => void
}

const ASKING = new URLSearchParams(location.search).get("shot") === "settings-old-private"

const SAYS: Record<OldPrivateGone, Key> = {
  deleted: "settings.agents.old.private.gone",
  clearing: "settings.agents.old.private.clearing",
  changed: "settings.agents.old.private.changed",
  unknown: "settings.agents.old.private.unknown",
}

const oldPrivateCount = (copies: OldPrivateCopy[]): number => copies.reduce((n, c) => n + c.messages, 0)

function oldPrivateLine(copy: OldPrivateCopy): string {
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
    if (held?.kind !== "listed") return
    ask(false)
    haptic("levelChange")
    deleteOldPrivate(held.mark)
      .catch((err: unknown): OldPrivateGone => {
        console.error("deleteOldPrivate", err)
        return "unknown"
      })
      .then(async (gone) => {
        const done = gone === "deleted" || gone === "clearing"
        announce(t(SAYS[gone]), done ? "info" : "error")
        if (done) return setHeld(null)
        const now = await oldPrivate()
        if (now) setHeld(now)
      })
      .catch((err: unknown) => console.error("oldPrivate", err))
  }
  return { held, asking, ask, remove }
}

export function oldPrivateRow({ held, ask }: OldPrivateHere, a: Acts): string {
  if (held?.kind === "unlisted") return row({ label: t("settings.agents.old.private"), hint: say("settings.agents.old.private.unlisted", {}, { command: "kiwi doctor --old-private" }) })
  if (!held?.copies.length) return ""
  const count = oldPrivateCount(held.copies)
  return row({
    label: t("settings.agents.old.private"),
    hint: count ? say("settings.agents.old.private.hint", { count }) : say("settings.agents.old.private.hint.summary"),
    line: a.act(t("settings.agents.old.private.delete"), () => ask(true)),
  })
}

export function OldPrivateConfirm({ old }: { old: OldPrivateHere }) {
  if (old.held?.kind !== "listed" || !old.held.copies.length) return null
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
