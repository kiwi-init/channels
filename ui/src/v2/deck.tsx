import { useEffect, useRef, useState } from "react"

import { isSpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import type { Draft } from "~/chat/composer"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { cx } from "~/kit/bits"
import { t } from "~/i18n/i18n"
import { liveOf } from "~/doing"
import type { Channel, Person, QuestionAsk } from "~/model"
import { openAsks } from "~/needs/open"
import { useActions } from "~/nav"
import { shown } from "~/names"
import { wordsPlain, wordsRaw } from "~/words"
import { coordinatorOf, leadPulse, type Pulse } from "~/v2/parts"

const DOT: Record<Pulse, string> = { working: "is-working", listening: "is-current", asleep: "is-todo", unsure: "is-todo", off: "is-needs" }

export function openDecisions(channel: Pick<Channel, "asks" | "you">): QuestionAsk[] {
  return openAsks(channel)
    .filter((a): a is QuestionAsk => a.kind === "question" && a.options.length > 0 && !a.step && !a.handoff && a.task === undefined && (!a.askedOf || a.askedOf.includes(channel.you)))
    .sort((a, b) => a.at - b.at)
}

export const optionParts = (option: string, i: number): { letter: string; label: string } => {
  const letter = String.fromCharCode(65 + i)
  const label = option.replace(new RegExp(`^\\s*${letter}\\s*[:.)]\\s*`, "i"), "")
  return { letter, label }
}

function LeadPulse({ channel, lead }: { channel: Channel; lead: Person }) {
  const actions = useActions()
  const pulse = leadPulse(lead)
  const name = shown(lead)
  const [restarting, setRestarting] = useState(false)
  const text =
    pulse === "working"
      ? `${name} · ${liveOf(lead)?.text ?? t("v2.pulse.working")}`
      : pulse === "listening"
        ? t("v2.pulse.listening", { name })
        : pulse === "asleep"
          ? t("v2.pulse.asleep", { name })
          : pulse === "unsure"
            ? t("v2.pulse.unsure", { name })
            : t("v2.pulse.off", { name })
  const harness = isSpawnHarness(lead.harness) ? lead.harness : null
  const canRestart = pulse === "off" && channel.youOwn && harness !== null
  return (
    <p className={cx("v2-pulse", `is-${pulse}`)} role="status" aria-live="polite">
      <span className={cx("v2-indicator", DOT[pulse])} aria-hidden="true" />
      <span className="v2-pulse-text">{text}</span>
      {canRestart && harness && (
        <button
          type="button"
          className="v2-pulse-act"
          disabled={restarting}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            haptic("generic")
            setRestarting(true)
            actions.switchAgent(channel.code, lead.name, harness)
          }}
        >
          {restarting ? t("v2.pulse.restarting") : t("v2.pulse.restart")}
        </button>
      )}
    </p>
  )
}

type Held = { ask: string; text: string; shown: string; until: number }

function DecisionDeck({ channel, ask, draft, place, onNext }: { channel: Channel; ask: QuestionAsk; draft: Draft; place: { at: number; of: number }; onNext: () => void }) {
  const actions = useActions()
  const [held, setHeld] = useState<Held | null>(null)
  const sending = useRef<Held | null>(null)
  useEffect(() => {
    sending.current = held
  }, [held])
  const code = channel.code
  const answer = actions.answerQuestion
  useEffect(() => {
    if (!held) return
    const timer = window.setTimeout(() => {
      haptic("levelChange")
      sending.current = null
      answer(code, held.ask, held.text)
      setHeld(null)
    }, held.until - Date.now())
    return () => window.clearTimeout(timer)
  }, [held, code, answer])
  useEffect(
    () => () => {
      const now = sending.current
      if (now) answer(code, now.ask, now.text)
    },
    [code, answer]
  )
  const pick = (text: string, label: string) => {
    haptic("generic")
    setHeld({ ask: ask.id, text, shown: label, until: Date.now() + UNDO_HOLD_MS })
  }
  const undo = () => {
    haptic("alignment")
    setHeld(null)
  }
  const typed = draft.text.trim()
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
            aria-label={t("v2.decide.next")}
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
        {ask.options.map((o, i) => {
          const { letter, label } = optionParts(wordsPlain(o, channel.nicknames), i)
          return (
            <button key={wordsRaw(o)} type="button" className="v2-chip" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(wordsRaw(o), `${letter} · ${label}`)}>
              <span className="v2-chip-letter">{letter}</span>
              <span className="v2-chip-label">{label}</span>
            </button>
          )
        })}
        {typed && (
          <button
            type="button"
            className="v2-chip is-typed"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              pick(typed, `“${typed.length > 40 ? `${typed.slice(0, 40)}…` : typed}”`)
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
