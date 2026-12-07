import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { limitWords } from "~/live/refused"
import type { Channel, Message, Sign } from "~/model"
import { useAct } from "~/nav"
import { SENT } from "~/sent"

const notSent = (channel: Channel, why: string): Key => (limitWords(why) ? "chat.message.not.sent.limit" : channel.connection !== "live" ? "chat.message.not.sent.offline" : "chat.message.not.sent")

export function Unsent({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  if (m.failed === undefined) return null
  return (
    <p className="msg-failed" role="status" title={m.failed}>
      {t(notSent(channel, m.failed))}
      <button type="button" className="msg-failed-act" onClick={() => actions.retry(channel.code, m.seq)}>
        {t("chat.message.retry")}
      </button>
      <button type="button" className="msg-failed-act" onClick={() => actions.discard(channel.code, m.seq)}>
        {m.block !== undefined ? t("chat.message.back.to.draft") : t("chat.message.delete")}
      </button>
    </p>
  )
}

export function AskLead({ channel, m, ask }: { channel: Channel; m: Message; ask: NonNullable<Sign["ask"]> }) {
  const { actions } = useAct()
  return (
    <button
      type="button"
      className="msg-receipt-act"
      onClick={() => actions.send(channel.code, m.where, `@${ask.to} ${ask.about} ${SENT.busyAsk}`, { replyTo: m.seq, ...(m.inThread === undefined ? {} : { inThread: m.inThread }) })}
    >
      {t("chat.message.ask.lead", { name: ask.name })}
    </button>
  )
}
