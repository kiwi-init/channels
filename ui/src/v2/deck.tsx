import "~/i18n/en/v2"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"

import { isSpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import type { Draft } from "~/chat/composer"
import type { Loan } from "~/chat/drafts"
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

type Held = { ask: string; text: string; shown: string; until: number; loan?: Loan | undefined }

export async function sendHeld({ ask, text, loan }: Pick<Held, "ask" | "text" | "loan">, open: boolean, answer: (ask: string, text: string) => Promise<boolean>): Promise<void> {
  if (open && (await answer(ask, text))) loan?.gone()
  else loan?.back()
}

function DecisionDeck({
  channel,
  ask,
  draft,
  place,
  open,
  onNext,
}: {
  channel: Channel
  ask: QuestionAsk
  draft: Draft
  place: { at: number; of: number }
  open: RefObject<ReadonlySet<string>>
  onNext: () => void
}) {
  const actions = useActions()
  const busy = useAnswering().has(heldKey(channel.code, ask.id))
  const [held, setHeld] = useState<Held | null>(null)
  const sending = useRef<Held | null>(null)
  const code = channel.code
  const { answerQuestion } = actions
  const send = useCallback((now: Held) => void sendHeld(now, open.current.has(now.ask), (id, text) => answerQuestion(code, id, text)), [answerQuestion, code, open])
  useEffect(() => {
    if (!held) return
    const timer = window.setTimeout(() => {
      haptic("levelChange")
      sending.current = null
      send(held)
      setHeld(null)
    }, held.until - Date.now())
    return () => window.clearTimeout(timer)
  }, [held, send])
  useEffect(
    () => () => {
      const now = sending.current
      if (!now) return
      sending.current = null
      send(now)
    },
    [send]
  )
  const pick = (text: string, label: string, loan?: Loan) => {
    haptic("generic")
    const next = { ask: ask.id, text, shown: label, until: Date.now() + UNDO_HOLD_MS, loan }
    sending.current = next
    setHeld(next)
  }
  const undo = () => {
    haptic("alignment")
    sending.current = null
    held?.loan?.back()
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
      {ask.openToAll && <p className="v2-decide-open">{t("v2.ask.open.to.all")}</p>}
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
              pick(typed, `“${typed.length > 40 ? `${cutText(typed, 40)}…` : typed}”`, draft.lend())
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
  const ids = asks.map((a) => a.id).join(" ")
  const open = useRef<ReadonlySet<string>>(new Set())
  useLayoutEffect(() => {
    open.current = new Set(ids.split(" "))
  }, [ids])
  const at = asks.length ? turn % asks.length : 0
  const ask = asks[at]
  if (!lead && !ask) return null
  return (
    <div className="v2-deck">
      {ask && <DecisionDeck key={ask.id} channel={channel} ask={ask} draft={draft} place={{ at: at + 1, of: asks.length }} open={open} onNext={() => setTurn(at + 1)} />}
      {lead && <LeadPulse channel={channel} lead={lead} />}
    </div>
  )
}
