import "~/i18n/en/shell-later"
import "~/styles/term.css"

import { Suspense, useEffect, useState, type ReactNode } from "react"

import { useOwnAgent } from "~/agents/own"
import { t } from "~/i18n/i18n"
import { Track } from "~/kit/glide"
import { later } from "~/kit/later"
import type { Channel } from "~/model"
import { closePane } from "~/panes/ops"
import { findLeaf, layoutOf } from "~/panes/store"

const TerminalPanel = later(() => import("~/term/panel").then((m) => m.TerminalPanel))

export function AgentDm({ channel, name, children }: { channel: Channel; name: string; children: ReactNode }) {
  const { agent } = useOwnAgent(channel.code, name)
  const [messages, setMessages] = useState(false)
  const pane = agent && !agent.dead ? agent.pane : null
  const code = channel.code
  useEffect(() => {
    if (!pane || messages) return
    const beside = findLeaf(layoutOf(code).root, (leaf) => leaf.doc?.kind === "terminal" && leaf.doc.pane === pane)
    if (beside) closePane(code, beside.id)
  }, [code, pane, messages])
  if (!pane) return children
  return (
    <div className="agent-dm">
      <Track className="seg agent-dm-seg" role="group" aria-label={t("term.dm.view")}>
        <button type="button" aria-pressed={!messages} onClick={() => setMessages(false)}>
          {t("term.label")}
        </button>
        <button type="button" aria-pressed={messages} onClick={() => setMessages(true)}>
          {t("term.dm.messages")}
        </button>
      </Track>
      {messages ? (
        children
      ) : (
        <div className="agent-dm-term">
          <Suspense fallback={null}>
            <TerminalPanel pane={pane} />
          </Suspense>
        </div>
      )}
    </div>
  )
}
