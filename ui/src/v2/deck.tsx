import { useCallback, useEffect, useRef, useState } from "react"

import { isSpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import type { Draft } from "~/chat/composer"
import { useReplying } from "~/chat/reply"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { cx } from "~/kit/bits"
import { t } from "~/i18n/i18n"
import { isDown, stateIn, tickOf } from "~/agent-state"
import { useElapsedNow } from "~/kit/time"
import { lineOf, tally, type StateLine } from "~/v2/lead-state"
import { busySince, nowLine } from "~/v2/now-line"
import { useDoingNow } from "~/live/doing-now"
import { pulseWords } from "~/v2/pulse"
import { useAnswering } from "~/live/answering"
import type { Channel, Person, QuestionAsk } from "~/model"
import { useActions } from "~/nav"
import { shown } from "~/names"
import { wordsPlain, wordsRaw } from "~/words"
import { altHint, dialogOpen } from "~/kit/keys"
import { openedRun } from "~/live/store"
import { heldKey } from "~/v2/held"
import { answerKey, coordinatorOf, openDecisions, optionParts } from "~/v2/parts"
import { cutText } from "~/kit/cut-text"

const DOT: Record<StateLine["tone"], string> = { working: "is-working", listening: "is-current", asleep: "is-todo", unsure: "is-todo", off: "is-needs", trouble: "is-needs" }

function LeadPulse({ channel, lead }: { channel: Channel; lead: Person }) {
  const actions = useActions()
  const doing = useDoingNow(channel.code)?.get(lead.name)
  const state = stateIn(channel, lead)
  const busy = doing ? doing.working : state.kind === "working"
  const now = useElapsedNow(busySince(lead, doing), busy, tickOf(lead))
  const line = nowLine(state, lead, doing, now)
  const tone = line.busy ? "working" : state.kind === "working" ? "listening" : lineOf(state).tone
  const name = shown(lead)
  const [asked, setAsked] = useState<number | null>(null)
  const words = pulseWords(state, name, line)
  const harness = isSpawnHarness(lead.harness) ? lead.harness : null
  const canRestart = isDown(state) && channel.youOwn && harness !== null
  const restarting = asked === lead.lastSeen
  return (
    <p className={cx("v2-pulse", !line.busy && state.kind === "listening" && "is-resting", tone === "trouble" ? "is-off" : `is-${tone}`)}>
      <span className="sr" role="status">
        {words.spoken}
      </span>
      <span className={cx("v2-indicator", DOT[tone])} aria-hidden="true" />
      <span className="v2-pulse-text">{words.shown}</span>
      {(line.busy || state.kind === "command") && line.at && <span className="v2-pulse-age num">{tally(now - line.at)}</span>}
      {canRestart && harness && (
        <button
          type="button"
          className="v2-pulse-act"
          disabled={restarting}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            haptic("generic")
            setAsked(lead.lastSeen)
            actions.switchAgent(channel.code, lead.name, harness)
          }}
        >
          {restarting ? t("v2.pulse.restarting") : t("v2.pulse.restart")}
        </button>
      )}
    </p>
  )
}

export type HeldAnswer = { ask: string; text: string; shown: string; until: number; draft?: string }

export const heldAnswer = (ask: string, text: string, shown: string, until: number, typed?: string): HeldAnswer => ({
  ask,
  text,
  shown,
  until,
  ...(typed !== undefined ? { draft: typed } : {}),
})

export const heldStillOpen = (run: { state: { openAsks: readonly { seq: number }[] } } | null, ask: string): boolean => !run || run.state.openAsks.some((a) => a.seq === Number(ask))

export function sendHeldAnswer(
  run: { state: { openAsks: readonly { seq: number }[] } } | null,
  code: string,
  ask: string,
  text: string,
  answer: (code: string, ask: string, text: string) => void
): void {
  if (!heldStillOpen(run, ask)) return
  answer(code, ask, text)
}

export const restoreHeldDraft = (draft: Draft, held: Pick<HeldAnswer, "draft"> | null): void => {
  if (held?.draft !== undefined) draft.restore(held.draft)
}

function DecisionDeck({ channel, ask, draft, place, onNext }: { channel: Channel; ask: QuestionAsk; draft: Draft; place: { at: number; of: number }; onNext: () => void }) {
  const actions = useActions()
  const busy = useAnswering().has(heldKey(channel.code, ask.id))
  const [held, setHeld] = useState<HeldAnswer | null>(null)
  const sending = useRef<HeldAnswer | null>(null)
  const code = channel.code
  const answer = actions.answerQuestion
  const sendHeld = useCallback((now: HeldAnswer) => sendHeldAnswer(openedRun(code), code, now.ask, now.text, answer), [code, answer])
  useEffect(() => {
    if (!held) return
    const timer = window.setTimeout(() => {
      haptic("levelChange")
      sending.current = null
      sendHeld(held)
      setHeld(null)
    }, held.until - Date.now())
    return () => window.clearTimeout(timer)
  }, [held, sendHeld])
  useEffect(
    () => () => {
      const now = sending.current
      if (now) sendHeld(now)
    },
    [sendHeld]
  )
  const pick = (text: string, label: string, typed?: string) => {
    haptic("generic")
    const next = heldAnswer(ask.id, text, label, Date.now() + UNDO_HOLD_MS, typed)
    sending.current = next
    setHeld(next)
  }
  const undo = () => {
    haptic("alignment")
    sending.current = null
    restoreHeldDraft(draft, held)
    setHeld(null)
  }
  const options = ask.options.map((o, i) => ({ raw: wordsRaw(o), ...optionParts(wordsPlain(o, channel.nicknames), i) }))
  const latest = useRef({ options, pick })
  useEffect(() => {
    latest.current = { options, pick }
  })
  const waiting = held !== null || busy
  const replying = useReplying()
  const count = options.length
  useEffect(() => {
    if (waiting) return
    const onKey = (e: KeyboardEvent) => {
      const i = answerKey(e, count)
      const o = i === null ? undefined : latest.current.options[i]
      if (!o || e.defaultPrevented || dialogOpen()) return
      e.preventDefault()
      latest.current.pick(o.raw, `${o.letter} · ${o.label}`)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [waiting, count])
  const typed = replying?.quoting ? "" : draft.text.trim()
  if (held)
    return (
      <div className="v2-decide is-held" role="status">
        <span className="v2-decide-fill" style={{ animationDuration: `${UNDO_HOLD_MS}ms` }} aria-hidden="true" />
        <span className="v2-decide-sent">{t("v2.decide.answering", { answer: held.shown })}</span>
        <button type="button" className="v2-decide-undo" onMouseDown={(e) => e.preventDefault()} onClick={undo}>
          {t("v2.decide.undo")}
        </button>
      </div>
    )
  return (
    <div className="v2-decide" role="group" aria-label={wordsPlain(ask.text, channel.nicknames)}>
      <div className="v2-decide-head">
        <p className="v2-decide-q" title={wordsPlain(ask.text, channel.nicknames)}>
          {wordsPlain(ask.text, channel.nicknames)}
        </p>
        {place.of > 1 && (
          <button
            type="button"
            className="v2-decide-count num"
            aria-label={t("v2.decide.next.at", { at: place.at, of: place.of })}
            title={t("v2.decide.next")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              haptic("alignment")
              onNext()
            }}
          >
            {place.at} / {place.of}
            <span aria-hidden="true"> ›</span>
          </button>
        )}
      </div>
      <div className="v2-decide-row">
        {options.map(({ raw, letter, label }) => {
          return (
            <button
              key={raw}
              type="button"
              className="v2-chip"
              disabled={busy}
              title={altHint(letter)}
              aria-keyshortcuts={`Alt+${letter}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(raw, `${letter} · ${label}`)}
            >
              <span className="v2-chip-letter">{letter}</span>
              <span className="v2-chip-label">{label}</span>
            </button>
          )
        })}
        {typed && (
          <button
            type="button"
            className="v2-chip is-typed"
            disabled={busy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              pick(typed, `“${typed.length > 40 ? `${cutText(typed, 40)}…` : typed}”`, typed)
              draft.clear()
            }}
          >
            <span className="v2-chip-label">{t("v2.decide.typed")}</span>
          </button>
        )}
      </div>
    </div>
  )
}

export function Deck({ channel, draft }: { channel: Channel; draft: Draft }) {
  const lead = coordinatorOf(channel)
  const asks = openDecisions(channel)
  const [turn, setTurn] = useState(0)
  const at = asks.length ? turn % asks.length : 0
  const ask = asks[at]
  if (!lead && !ask) return null
  return (
    <div className="v2-deck">
      {ask && <DecisionDeck key={ask.id} channel={channel} ask={ask} draft={draft} place={{ at: at + 1, of: asks.length }} onNext={() => setTurn(at + 1)} />}
      {lead && <LeadPulse channel={channel} lead={lead} />}
    </div>
  )
}
