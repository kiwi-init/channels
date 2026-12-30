import "~/i18n/en/chat-later"
import "~/i18n/en/needs"
import { useEffect, useState } from "react"
import { t } from "~/i18n/i18n"
import { tr } from "~/i18n/rich"
import { clock } from "~/kit/time"
import { useAnswering } from "~/live/answering"
import type { Channel, PermissionAsk } from "~/model"
import { useAct } from "~/nav"
import { nickname } from "~/names"
import { heldKey } from "~/v2/held"

function usePast(at: number | undefined): boolean {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (at === undefined || now > at) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(at - now + 50, 2 ** 31 - 1))
    return () => window.clearTimeout(timer)
  }, [at, now])
  return at !== undefined && now > at
}

export default function PermissionCard({ channel, ask }: { channel: Channel; ask: PermissionAsk }) {
  const { actions } = useAct()
  const busy = useAnswering().has(heldKey(channel.code, ask.id))
  const expired = usePast(ask.expiresAt)
  const lines = [
    ...`${ask.code}${ask.cwd ? t("needs.permission.in", { cwd: ask.cwd }) : ""}`.split("\n").map((line) => ` ${line}`),
    ...(ask.replaced?.split("\n").map((line) => `-${line}`) ?? []),
    ...(ask.content?.split("\n").map((line) => `${ask.replaced !== undefined ? "+" : " "}${line}`) ?? []),
  ]
  const allowed = ask.canAllow || ask.canDeny || ask.allower
  return (
    <div className="ask">
      <p className="ask-title">
        {ask.summary ? (
          <>
            {ask.summary} <span className="dim">· {ask.tool}</span>
          </>
        ) : (
          ask.tool
        )}
      </p>
      <pre className="ask-code">{lines.join("\n")}</pre>
      {ask.notes.map((note, i) => (
        <p key={i} className="ask-note tone-alert">
          {note}
        </p>
      ))}
      {ask.answer ? (
        <p className="ask-state">
          {tr(ask.answer.allow ? "chat.permission.card.allowed" : "chat.permission.card.denied", {
            who: ask.answer.by === channel.you ? t("chat.permission.card.you") : nickname(channel, ask.answer.by),
            time: <time>{clock(ask.answer.at)}</time>,
          })}
        </p>
      ) : expired && ask.expiresAt !== undefined ? (
        <p className="ask-state">{t("needs.permission.stopped", { time: clock(ask.expiresAt) })}</p>
      ) : !allowed ? null : (
        <>
          {(ask.canDeny || ask.canAllow) && (
            <div className="actions">
              {ask.canDeny && (
                <button type="button" className="btn is-small" disabled={busy} onClick={() => actions.answerPermission(channel.code, ask.id, false)}>
                  {t("chat.permission.card.deny")}
                </button>
              )}
              {ask.canAllow && (
                <button type="button" className="btn is-primary is-small" disabled={busy} onClick={() => actions.answerPermission(channel.code, ask.id, true)}>
                  {t("chat.permission.card.allow")}
                </button>
              )}
            </div>
          )}
          {!ask.canAllow && ask.allower && <p className="ask-note">{t("needs.permission.only", { name: nickname(channel, ask.allower) })}</p>}
          {ask.expiresAt !== undefined && (
            <p className="ask-note">
              <span className="ask-until" title={t("needs.permission.terminal.too")}>
                {t("needs.permission.until", { time: clock(ask.expiresAt) })}
              </span>
            </p>
          )}
        </>
      )}
    </div>
  )
}
