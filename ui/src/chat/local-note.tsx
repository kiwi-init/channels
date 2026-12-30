import "~/i18n/en/chat-message"
import { useEffect, useState } from "react"

import { t } from "~/i18n/i18n"
import type { Channel, Local } from "~/model"
import { nickname } from "~/names"
import { useActions } from "~/nav"

const QUIET_MS = 4_000

function useLate(at: number): boolean {
  const [late, setLate] = useState(() => Date.now() - at >= QUIET_MS)
  useEffect(() => {
    if (late) return
    const timer = setTimeout(() => setLate(true), Math.max(0, at + QUIET_MS - Date.now()))
    return () => clearTimeout(timer)
  }, [late, at])
  return late
}

export function localWords(local: Local, name: string, late: boolean): string[] {
  const { copy, held, unheard } = local
  return [
    ...(unheard === undefined ? [] : [t("chat.local.unheard", { name })]),
    ...(held && late ? [t("chat.local.held", { name })] : []),
    ...(copy.state === "refused" ? [t("chat.local.refused")] : copy.state === "unknown" ? [t("chat.local.unknown")] : copy.state === "waiting" && (late || copy.why) ? [t("chat.local.waiting")] : []),
  ]
}

export function LocalNote({ channel, at, local }: { channel: Channel; at: number; local: Local }) {
  const late = useLate(at)
  const actions = useActions()
  const words = localWords(local, channel.lead ? nickname(channel, channel.lead) : "", late)
  if (!words.length) return null
  const why = [local.unheard, local.copy.why].filter(Boolean).join(" · ")
  return (
    <p className="msg-receipt" role="status" {...(why ? { title: why } : {})}>
      {words.join(" · ")}
      {local.held && (
        <button type="button" className="msg-receipt-act" onClick={() => actions.takeBack(channel.code, local.id)}>
          {t("chat.local.take.back")}
        </button>
      )}
    </p>
  )
}

export function Detour({ channel }: { channel: Channel }) {
  const { detour } = channel
  if (!detour || !channel.lead) return null
  const name = nickname(channel, channel.lead)
  const unproved = detour.code === "not_here" || detour.code === "not_proved" || detour.code === "not_owner"
  return (
    <p className="compose-hint" role="status" title={detour.why || undefined}>
      {detour.code === "harness_cant" ? t("chat.local.detour.harness", { name }) : t(unproved ? "chat.local.detour.unproved" : "chat.local.detour", { name })}
    </p>
  )
}
