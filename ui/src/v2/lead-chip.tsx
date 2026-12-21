import { useCallback, useEffect, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"
import { isSpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { stateIn, UNARMED_TICK_MS } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { useMoved } from "~/kit/glide"
import { haptic } from "~/kit/haptic"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { announce } from "~/kit/toasts"
import { ago, useNow } from "~/kit/time"
import type { Channel, Person } from "~/model"
import { useApp, useGo } from "~/nav"
import { shown } from "~/names"
import { personGo } from "~/person-go"
import { lineOf, tally, type StateLine } from "~/v2/lead-state"
import { coordinatorOf } from "~/v2/parts"
import { useDismiss } from "~/v2/dismiss"

export function LeadChip({ channel }: { channel: Channel }) {
  const lead = coordinatorOf(channel)
  if (!lead || lead.you) return null
  return <Chip channel={channel} lead={lead} />
}

function Chip({ channel, lead }: { channel: Channel; lead: Person }) {
  const { app } = useApp()
  const go = useGo()
  const [open, setOpen] = useState(false)
  const [asked, setAsked] = useState<number | null>(null)
  const waiting = useRef(false)
  const root = useRef<HTMLDivElement>(null)
  const ticking = stateIn(channel, lead).kind === "working"
  const now = useNow(ticking ? 1000 : lead.unarmed ? UNARMED_TICK_MS : null)
  const line = lineOf(stateIn(channel, lead, now))
  const moved = useMoved(line.tone)
  const name = shown(lead)
  const harness = isSpawnHarness(lead.harness) ? lead.harness : null
  const canRestart = line.tone === "off" && channel.youOwn && harness !== null
  const tone = line.tone
  const restarting = asked === lead.lastSeen && tone === "off"
  const stop = app.actions.stopAgent
  useEffect(() => {
    if (!waiting.current || tone === "off") return
    waiting.current = false
    haptic("levelChange")
    announce(t("v2.lead.back", { name }), "info", { label: t("v2.lead.undo"), run: () => stop(channel.code, lead.name) })
  }, [tone, name, stop, channel.code, lead.name])
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, close, root)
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
          onClick={() => {
            haptic("generic")
            waiting.current = true
            setAsked(lead.lastSeen)
            app.actions.switchAgent(channel.code, lead.name, harness)
          }}
        >
          {restarting ? <span className="v2-lead-spin" aria-hidden="true" /> : <Icon name="play" size={10} />}
          {restarting ? t("v2.lead.restarting") : t("v2.lead.restart")}
        </button>
      )}
      {open && <Card lead={lead} line={line} now={now} onMessage={() => (setOpen(false), go(personGo(channel, lead.name)))} />}
    </div>
  )
}

function Card({ lead, line, now, onMessage }: { lead: Person; line: StateLine; now: number; onMessage: () => void }) {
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
        <dd>{line.tone === "off" ? ago(lead.lastSeen, now) : t("kit.time.now")}</dd>
      </dl>
      <button type="button" className="v2-lead-msg" onClick={onMessage}>
        {t("v2.lead.message", { name: shown(lead) })}
      </button>
    </div>
  )
}
