import "~/i18n/en/shell-later"
import "~/styles/start.css"
import { useEffect, useRef } from "react"

import { Dot } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { copyText } from "~/kit/toasts"
import { ageOf, ago, useNow } from "~/kit/time"
import type { Channel } from "~/model"
import { useApp } from "~/nav"
import { t } from "~/i18n/i18n"
import { heldKey, hold, undoHeld, useHeld } from "~/v2/held"

export function Waiting({ channel }: { channel: Channel }) {
  const { app, go } = useApp()
  const now = useNow(30_000)
  const waiting = channel.waiting
  const pin = waiting?.code ?? ""
  const seen = useRef(pin)
  useEffect(() => {
    if (pin && pin !== seen.current) haptic("alignment")
    seen.current = pin
  }, [pin])
  const key = heldKey(channel.code, "leave")
  const leaving = useHeld().find((h) => h.id === key)
  if (!waiting) return null
  const since = ago(waiting.since, now)
  const cancel = () => {
    void app.actions.leaveChannel(channel.code)
    const next = app.channels.find((c) => c.code !== channel.code && c.state === "member")
    go(next ? { to: "channel", code: next.code } : { to: "home" })
  }
  const cancelHeld = () => {
    haptic("generic")
    hold(key, t("start.waiting.cancelling"), () => {
      haptic("levelChange")
      cancel()
    })
  }
  const owner = waiting.owner
  if (waiting.state === "declined")
    return (
      <main className="start-area">
        <div className="start-drag" />
        <div className="start-wait">
          <h1 className="start-title">{owner ? t("start.waiting.declined.named", { owner }) : t("start.waiting.declined")}</h1>
          <p className="start-sub">{t("start.waiting.declined.sub", { name: channel.title })}</p>
          <button type="button" className="btn" onClick={cancel}>
            {t("start.waiting.back")}
          </button>
        </div>
      </main>
    )
  return (
    <main className="start-area">
      <div className="start-drag" />
      <div className="start-wait">
        <p className="start-wait-state">
          <Dot status="doing" />
          {ageOf(waiting.since, now) === "now" ? t("start.waiting.asked.now") : t("start.waiting.asked.ago", { since })}
        </p>
        <h1 className="start-title">{owner ? t("start.waiting.for.named", { owner }) : t("start.waiting.for.owner", { name: channel.title })}</h1>
        {waiting.state === "unreachable" && <p className="start-hint is-error">{t("start.waiting.unreachable")}</p>}
        {waiting.problem && <p className="start-hint is-error">{waiting.problem}</p>}
        {waiting.code ? (
          <>
            <p className="start-sub">{t("start.waiting.tell.code")}</p>
            <p key={waiting.code} className="start-code" aria-label={t("start.waiting.your.code", { code: waiting.code.split("").join(" ") })}>
              {waiting.code}
            </p>
            <button type="button" className="btn is-quiet start-copy" onClick={() => void copyText(waiting.code)}>
              {t("start.waiting.copy")}
            </button>
          </>
        ) : (
          <p className="start-sub">{owner ? t("start.waiting.code.soon.named", { owner }) : t("start.waiting.code.soon")}</p>
        )}
        {leaving ? (
          <p className="start-leaving" role="status">
            <span>{leaving.label}</span>
            <button
              type="button"
              className="btn"
              onClick={() => {
                haptic("alignment")
                undoHeld(key)
              }}
            >
              {t("start.waiting.undo")}
            </button>
            <span className="start-drain" style={{ animationDuration: `${leaving.ms}ms` }} aria-hidden="true" />
          </p>
        ) : (
          <button type="button" className="btn is-quiet" onClick={cancelHeld}>
            {t("start.waiting.cancel")}
          </button>
        )}
      </div>
    </main>
  )
}
