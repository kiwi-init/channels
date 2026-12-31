import "~/i18n/en/v2"
import { useCallback, useEffect, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { isSpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { isDown, stateIn, tickOf } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { useMoved } from "~/kit/glide"
import { haptic } from "~/kit/haptic"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { announce } from "~/kit/toasts"
import { ago, useElapsedNow } from "~/kit/time"
import type { Channel, Person } from "~/model"
import { useApp, useGoToType } from "~/nav"
import { shown } from "~/names"
import { agentGo } from "~/v2/lead-place"
import { lineOf, tally, type StateLine } from "~/v2/lead-state"
import { busySince, nowLine, type NowLine } from "~/v2/now-line"
import { useDoingNow } from "~/live/doing-now"
import { coordinatorOf } from "~/v2/parts"
import { Spin } from "~/v2/spin"
import { useDismiss } from "~/v2/dismiss"

export function LeadChip({ channel, agent, listed }: { channel: Channel; agent?: Person | undefined; listed?: boolean }) {
  const lead = agent ?? coordinatorOf(channel)
  if (!lead || lead.you || lead.left || (listed && !isDown(stateIn(channel, lead)))) return null
  return <Chip key={lead.name} channel={channel} lead={lead} here={!!agent} />
}

function Chip({ channel, lead, here }: { channel: Channel; lead: Person; here: boolean }) {
  const { app } = useApp()
  const goToType = useGoToType()
  const [open, setOpen] = useState(false)
  const [asked, setAsked] = useState<number | null>(null)
  const waiting = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const state = stateIn(channel, lead)
  const down = isDown(state)
  const doing = useDoingNow(channel.code)?.get(lead.name)
  const busy = doing ? doing.working : state.kind === "working"
  const now = useElapsedNow(busySince(lead, doing), busy, tickOf(lead))
  const line = chipLine(lineOf(state), nowLine(state, lead, doing, now))
  const moved = useMoved(line.tone)
  const name = shown(lead)
  const harness = isSpawnHarness(lead.harness) ? lead.harness : null
  const canRestart = down && channel.youOwn && harness !== null
  const restarting = asked === lead.lastSeen && down
  const stop = app.actions.stopAgent
  useEffect(() => {
    if (!waiting.current || down) return
    waiting.current = false
    haptic("levelChange")
    announce(t("v2.lead.back", { name }), "info", { label: t("v2.lead.undo"), run: () => stop(channel.code, lead.name) })
  }, [down, name, stop, channel.code, lead.name])
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, close, root)
  if (!here && state.kind === "listening" && line.tone === "listening") return null
  return (
    <div className="v2-anchor v2-lead" ref={root}>
      <button
        type="button"
        className={cx("v2-lead-chip", `is-${line.tone}`, open && "is-active")}
        aria-expanded={open}
        aria-label={t("v2.lead.label", { name, state: line.word })}
        onClick={() => setOpen((was) => !was)}
      >
        <span key={line.tone} className={cx("v2-lead-dot", moved && "is-moved")} aria-hidden="true" />
        <span className="v2-lead-word">{line.word}</span>
        {line.tone === "working" && line.since && <span className="v2-lead-time num">{tally(now - line.since)}</span>}
      </button>
      {canRestart && harness && (
        <button
          type="button"
          className={cx("v2-lead-go", restarting && "is-busy")}
          disabled={restarting}
          title={restarting ? t("v2.lead.restarting") : t("v2.lead.restart")}
          onClick={() => {
            haptic("generic")
            waiting.current = true
            setAsked(lead.lastSeen)
            app.actions.switchAgent(channel.code, lead.name, harness)
          }}
        >
          {restarting ? <Spin /> : <Icon name="play" size={10} />}
          {restarting ? t("v2.lead.restarting") : t("v2.lead.restart")}
        </button>
      )}
      {open && <Card lead={lead} line={line} down={down} now={now} onMessage={here ? undefined : () => (setOpen(false), goToType(channel.code, agentGo(channel, lead.name)))} />}
    </div>
  )
}

function chipLine(line: StateLine, now: NowLine): StateLine {
  if (now.busy) return { tone: "working", word: now.text, ...(now.at ? { since: now.at } : {}) }
  return { ...line, tone: line.tone === "working" ? "listening" : line.tone, word: now.text }
}

function Card({ lead, line, down, now, onMessage }: { lead: Person; line: StateLine; down: boolean; now: number; onMessage: (() => void) | undefined }) {
  const runs = [lead.harness ? harnessName(lead.harness) : undefined, lead.model].filter(Boolean).join(" · ")
  return (
    <div className="v2-popover v2-lead-pop" role="dialog" aria-label={shown(lead)}>
      <div className="v2-lead-head">
        <span className="v2-rail-logo">
          <HarnessLogo harness={lead.harness} size={14} />
        </span>
        <span className="v2-lead-name">{shown(lead)}</span>
        <span className={cx("v2-lead-state", `is-${line.tone}`)}>{line.word}</span>
      </div>
      {line.why && <p className="v2-lead-why">{line.why}</p>}
      <dl className="v2-lead-facts num">
        {runs && (
          <>
            <dt>{t("v2.lead.runs")}</dt>
            <dd>{runs}</dd>
          </>
        )}
        {lead.machine && (
          <>
            <dt>{t("v2.lead.on")}</dt>
            <dd>{lead.machine}</dd>
          </>
        )}
        <dt>{t("v2.lead.seen")}</dt>
        <dd>{down ? ago(lead.lastSeen, now) : t("kit.time.now")}</dd>
      </dl>
      {onMessage && (
        <button type="button" className="v2-lead-msg" onClick={onMessage}>
          {t("v2.lead.message", { name: shown(lead) })}
        </button>
      )}
    </div>
  )
}
