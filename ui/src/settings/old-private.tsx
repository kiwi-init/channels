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
  held: Held
  asking: boolean
  ask: (on: boolean) => void
  remove: () => void
  look: () => void
}

type Held = { kind: "none" } | { kind: "working" } | { kind: "stale" } | OldPrivate

const ASKING = new URLSearchParams(location.search).get("shot") === "settings-old-private"

const SAYS: Record<OldPrivateGone, Key> = {
  deleted: "settings.agents.old.private.gone",
  clearing: "settings.agents.old.private.clearing",
  changed: "settings.agents.old.private.changed",
  busy: "settings.agents.old.private.busy",
  unknown: "settings.agents.old.private.unknown",
}

const oldPrivateCount = (copies: OldPrivateCopy[]): number => copies.reduce((n, c) => n + (c.whole ?? c.messages), 0)

function oldPrivateWhat({ whole, messages }: OldPrivateCopy): string {
  if (whole === null) return messages ? t("settings.agents.old.private.count", { count: messages }) : t("settings.agents.old.private.summary")
  if (!whole) return t("settings.agents.old.private.whole.summary")
  const total = t("settings.agents.old.private.count", { count: whole })
  return messages ? t("settings.agents.old.private.whole", { total, count: messages }) : t("settings.agents.old.private.whole.more", { total })
}

function oldPrivateLine(copy: OldPrivateCopy): string {
  const day = dateFormat({ day: "numeric", month: "short", year: "numeric" })
  const from = copy.first === null ? null : day.format(copy.first)
  const to = copy.last === null ? null : day.format(copy.last)
  const when = from && to && from !== to ? `${from} – ${to}` : from
  return [oldPrivateWhat(copy), when].filter(Boolean).join(" · ")
}

export function useOldPrivate(): OldPrivateHere {
  const { app } = useApp()
  const [held, setHeld] = useState<Held>({ kind: "none" })
  const [asking, ask] = useState(ASKING)
  const { oldPrivate, deleteOldPrivate } = app.actions
  useEffect(() => {
    let live = true
    oldPrivate().then(
      (got) => live && setHeld(got ?? { kind: "none" }),
      () => {
        // the row only shows when there is something to delete; kiwi doctor says why it can't look
      }
    )
    return () => {
      live = false
    }
  }, [oldPrivate])
  const load = async () => {
    const now = await oldPrivate().catch((err: unknown) => {
      console.error("oldPrivate", err)
      return null
    })
    setHeld(now ?? { kind: "stale" })
  }
  const remove = async () => {
    if (held.kind !== "listed") return
    ask(false)
    setHeld({ kind: "working" })
    haptic("levelChange")
    const gone = await deleteOldPrivate(held.mark).catch((err: unknown): OldPrivateGone => {
      console.error("deleteOldPrivate", err)
      return "unknown"
    })
    announce(t(SAYS[gone]), gone === "deleted" ? "info" : "error")
    await load()
  }
  return { held, asking, ask, remove: () => void remove(), look: () => void load() }
}

export function oldPrivateRow({ held, ask, look }: OldPrivateHere, a: Acts): string {
  const label = t("settings.agents.old.private")
  switch (held.kind) {
    case "none":
      return ""
    case "working":
      return row({ label, hint: say("settings.agents.old.private.working") })
    case "stale":
      return row({ label, hint: say("settings.agents.old.private.stale"), line: a.act(t("settings.agents.check.again"), look) })
    case "unlisted":
      return row({ label, hint: say("settings.agents.old.private.unlisted", {}, { command: "kiwi doctor --old-private" }) })
    case "listed": {
      const rest = held.cleanup === "finished" ? "" : say(held.cleanup === "later" ? "settings.agents.old.private.clearing" : "settings.agents.old.private.cut")
      if (!held.copies.length) return rest && row({ label, hint: rest })
      const count = oldPrivateCount(held.copies)
      const hint = count ? say("settings.agents.old.private.hint", { count }) : say("settings.agents.old.private.hint.summary")
      return row({ label, hint: [hint, rest].filter(Boolean).join(" "), line: held.cleanup === "later" ? "" : a.act(t("settings.agents.old.private.delete"), () => ask(true)) })
    }
    default: {
      const never: never = held
      return never
    }
  }
}

export function OldPrivateConfirm({ old }: { old: OldPrivateHere }) {
  if (old.held.kind !== "listed" || !old.held.copies.length) return null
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
