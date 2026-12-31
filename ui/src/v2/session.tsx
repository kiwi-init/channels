import "~/i18n/en/v2"
import { useEffect, useState } from "react"
import type { AgentDoing, StepBody, StepState } from "@kiwi/core/agent-session.ts"

import { stateIn, tickOf } from "~/agent-state"
import { t } from "~/i18n/i18n"
import type { Key } from "~/i18n/en"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { useElapsedNow } from "~/kit/time"
import type { Channel, Person } from "~/model"
import { useActions } from "~/nav"
import { tally } from "~/v2/lead-state"
import { STEP_ICONS } from "~/v2/agent-peek"
import { busySince, nowLine, stepWords } from "~/v2/now-line"
import { SHOWN_STEPS, type Step } from "~/v2/session-rows"
import { Spin } from "~/v2/spin"

const LONG_MS = 2_000

const ENDED: Partial<Record<StepState, Key>> = { failed: "v2.step.failed", stopped: "v2.step.stopped" }

function Opened({ code, agent, id, state }: { code: string; agent: string; id: string; state: StepState }) {
  const ask = useActions().agentSession
  const [body, setBody] = useState<StepBody | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void ask(code, { agent, row: id })
      .then((got) => live && setBody(got?.hosted && "body" in got ? got.body : null))
      .catch(() => {
        // Its output can't be read now: the row says there is none, and opening it again asks again.
        if (live) setBody(null)
      })
    return () => {
      live = false
    }
  }, [ask, code, agent, id, state])
  if (body === undefined) return null
  const parts = [
    { text: body?.input, cut: body?.inputCut, label: t("v2.step.input") },
    { text: body?.output, cut: body?.outputCut, label: t("v2.step.output") },
  ]
  return (
    <div className="v2-step-body">
      {parts.map(({ text, cut, label }) =>
        text ? (
          <section key={label} aria-label={label}>
            <pre tabIndex={0}>{text}</pre>
            {cut && <p>{t("v2.step.cut")}</p>}
          </section>
        ) : null
      )}
      {!body?.output && state !== "running" && <p>{t("v2.step.none")}</p>}
    </div>
  )
}

function Since({ at }: { at: number }) {
  const now = useElapsedNow(at, true)
  return <span className="v2-step-end num">{tally(now - at)}</span>
}

function StepRow({ code, agent, step, working }: { code: string; agent: string; step: Step; working: boolean }) {
  const [open, setOpen] = useState(false)
  const thought = step.kind === "thought"
  const running = !thought && step.state === "running" && working
  const state = thought ? "done" : running || step.state !== "running" ? step.state : "stopped"
  const opens = thought || !!step.opens
  const words = thought ? step.text.replace(/\s+/g, " ") : stepWords(step, running ? "now" : "did")
  const took = !thought && step.ended ? step.ended - step.at : 0
  const ended = ENDED[state]
  const line = (
    <>
      {running ? <Spin /> : <Icon name={thought ? "info" : STEP_ICONS[step.does]} size={13} />}
      <span className="v2-step-words">{words}</span>
      {ended && <span className={cx("v2-step-end", state === "failed" && "is-failed")}>{t(ended)}</span>}
      {running && <Since at={step.at} />}
      {took >= LONG_MS && <span className="v2-step-end num">{tally(took)}</span>}
      {opens && (
        <span className="v2-step-turn" aria-hidden="true">
          <Icon name="forward" size={10} />
        </span>
      )}
    </>
  )
  return (
    <div className={cx("v2-step", running && "is-running", open && "is-open")}>
      {opens ? (
        <button type="button" className="v2-step-line" aria-expanded={open} title={!thought && step.about ? step.about : undefined} onClick={() => setOpen((was) => !was)}>
          {line}
        </button>
      ) : (
        <p className="v2-step-line">{line}</p>
      )}
      {open && (thought ? <p className="v2-step-thought">{step.text}</p> : <Opened code={code} agent={agent} id={step.id} state={state} />)}
    </div>
  )
}

export function Steps({ code, agent, steps, working }: { code: string; agent: string; steps: readonly Step[]; working: boolean }) {
  const [all, setAll] = useState(false)
  const hidden = Math.max(0, steps.length - SHOWN_STEPS)
  const folds = hidden > 1
  return (
    <>
      {folds && (
        <button type="button" className="v2-step-more" aria-expanded={all} onClick={() => setAll((was) => !was)}>
          {all ? t("v2.step.hide") : t("v2.step.more", { count: hidden })}
        </button>
      )}
      {(folds && !all ? steps.slice(hidden) : steps).map((s) => (
        <StepRow key={s.id} code={code} agent={agent} step={s} working={working} />
      ))}
    </>
  )
}

export function Told({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={cx("v2-step", open && "is-open")}>
      <button type="button" className="v2-step-line" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
        <Icon name="forward" size={13} />
        <span className="v2-step-words">
          {t("v2.step.prompt")} · {text.replace(/`/g, "").replace(/\s+/g, " ")}
        </span>
      </button>
      {open && <p className="v2-step-thought">{text}</p>}
    </div>
  )
}

export function Now({ channel, person, doing }: { channel: Channel; person: Person; doing: AgentDoing | undefined }) {
  const state = stateIn(channel, person)
  const background = person.activity?.command?.kind === "waits"
  const busy = doing ? doing.working : state.kind === "working"
  const since = busy ? busySince(person, doing) : (doing?.step?.at ?? person.activity?.since)
  const now = useElapsedNow(since, busy || background, tickOf(person))
  const line = nowLine(state, person, doing, now)
  if (!line.busy && !line.trouble && !background) return null
  return (
    <p className={cx("v2-session-now", line.trouble && "is-needs")} data-aside="" aria-live="off">
      {line.busy && <Spin />}
      <span className="v2-step-words">{line.text}</span>
      {line.at && <span className="v2-step-end num">{tally(now - line.at)}</span>}
    </p>
  )
}
