import "~/i18n/en/specs"
import { useEffect, useRef } from "react"

import { compactAt, useNames, useTaskIds } from "~/chat/conversation"
import { MessageRow } from "~/chat/message"
import { useWhole } from "~/chat/whole"
import { t } from "~/i18n/i18n"
import { motionOk } from "~/kit/motion"
import type { Channel, Spec } from "~/model"
import { Forks } from "~/specs/fork"
import { chatOf } from "~/specs/read"

export function Talk({ channel, spec }: { channel: Channel; spec: Spec }) {
  const names = useNames(channel)
  const taskIds = useTaskIds(channel)
  const messages = chatOf(channel, spec)
  useWhole(channel.code, "spec", messages)
  const end = useRef<HTMLDivElement>(null)
  const seen = useRef<number | undefined>(undefined)
  const last = messages.at(-1)?.seq
  useEffect(() => {
    if (seen.current !== undefined && last !== undefined && last > seen.current) end.current?.scrollIntoView({ block: "end", behavior: motionOk() ? "smooth" : "auto" })
    seen.current = last
  }, [last])
  return (
    <section id="spec-talk" className="spec-talk-all" aria-label={t("specs.page.inside")}>
      {messages.length ? (
        <div className="inside-wire-list">
          {messages.map((m, i) => (
            <MessageRow key={m.seq} channel={channel} m={m} compact={compactAt(messages, i)} names={names} tasks={taskIds} inThread />
          ))}
        </div>
      ) : (
        <p className="inside-none">{t("specs.inside.empty")}</p>
      )}
      <div ref={end} />
      <Forks channel={channel} spec={spec} />
    </section>
  )
}
