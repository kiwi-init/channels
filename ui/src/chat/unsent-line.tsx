import "~/i18n/en/chat-message"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { limitWords, notTheirs } from "~/live/refused"
import type { Channel, Message } from "~/model"
import { useAct } from "~/nav"
import { wordsRaw } from "~/words"

function notSent(channel: Channel, why: string, waits: Message["waits"]): Key {
  if (limitWords(why)) return "chat.message.not.sent.limit"
  const isLive = channel.connection === "live"
  if (waits && (isLive || waits !== "soon")) return "chat.message.not.sent.why"
  return isLive ? "chat.message.not.sent" : "chat.message.not.sent.offline"
}

const isHere = (channel: Channel, name: string): boolean => channel.people.some((p) => p.name === name && p.kind === "human")

const canGoAgain = (channel: Channel, m: Message): boolean => !m.onlyBack && !notTheirs(m) && (m.waits !== "left" || (m.where.kind === "dm" && isHere(channel, m.where.with)))

export function Unsent({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  if (m.preparing || m.awaits)
    return (
      <p className="msg-failed is-preparing" role="status">
        {t(m.preparing ? "chat.message.preparing" : "chat.message.awaits")}
      </p>
    )
  if (m.failed === undefined) return null
  return (
    <p className="msg-failed" role="status" title={m.failed}>
      {t(m.lostImages ? "chat.message.attachments.lost" : m.unsure ? "chat.message.not.confirmed" : notSent(channel, m.failed, m.waits), { why: m.failed })}
      {canGoAgain(channel, m) && (!m.lostImages || (m.lostImages === "choice" && !!wordsRaw(m.text).trim())) && (
        <button type="button" className="msg-failed-act" onClick={() => actions.retry(channel.code, m.seq)}>
          {t(m.lostImages ? "chat.message.send.without" : "chat.message.retry")}
        </button>
      )}
      <button type="button" className="msg-failed-act" onClick={() => actions.discard(channel.code, m.seq)}>
        {t(m.lostImages ? "chat.message.remove" : m.block !== undefined ? "chat.message.back.to.draft" : "chat.message.delete")}
      </button>
    </p>
  )
}
