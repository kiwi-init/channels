import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { AgentDoing, SessionRow, StepBody, StepDoes, StepState } from "@kiwi/core/agent-session.ts"

import { stateIn } from "~/agent-state"
import { Body } from "~/chat/body"
import { Composer } from "~/chat/composer"
import { compactAt, quoteOf, useNames, useTaskIds } from "~/chat/conversation"
import { EditHere } from "~/chat/editing"
import { MessageRow } from "~/chat/message"
import { jumpTo, ReplyContext, type Quoting, type Replying } from "~/chat/reply"
import { useStick } from "~/chat/stick"
import { t } from "~/i18n/i18n"
import type { Key } from "~/i18n/en"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { day, sameDay, useNow } from "~/kit/time"
import { openMessage } from "~/live/open-message"
import type { Channel, Person, Where } from "~/model"
import { nickname, shown } from "~/names"
import { sameWhere, useActions } from "~/nav"
import { tally } from "~/v2/lead-state"
import { nowLine, stepWords } from "~/v2/now-line"
import { blocksOf, keepRows, SHOWN_STEPS, type Step } from "~/v2/session-rows"
import { wrote } from "~/words"

const PAGE = 200
const LIVE_MS = 1_000
const REST_MS = 3_000
const LONG_MS = 2_000

interface Read {
  rows: SessionRow[]
  more: boolean
  limit: number
}

function useSession(code: string, agent: string, limit: number): Read | null {
  const ask = useActions().agentSession
  const [read, setRead] = useState<Read | null>(null)
  useEffect(() => {
    let live = true
    let seen: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = async () => {
      clearTimeout(timer)
      let wait = REST_MS
      if (!document.hidden) {
        try {
          const got = await ask(code, { agent, limit, ...(seen ? { seen } : {}) })
          if (!live) return
          if (got?.hosted && got.working) wait = LIVE_MS
          if (got?.hosted && "rows" in got) {
            seen = got.seen ?? undefined
            setRead((was) => ({ rows: keepRows(was?.rows ?? [], got.rows), more: got.more, limit }))
          } else if (!got?.hosted) setRead((was) => was ?? { rows: [], more: false, limit })
        } catch {
          // The daemon is restarting or busy: what was read stays, and the next look asks again.
          if (!live) return
          setRead((was) => was ?? { rows: [], more: false, limit })
        }
      }
      clearTimeout(timer)
      timer = setTimeout(look, wait)
    }
    const back = () => {
      if (!document.hidden) void look()
    }
    void look()
    document.addEventListener("visibilitychange", back)
    return () => {
      live = false
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", back)
    }
  }, [ask, code, agent, limit])
  return read
}

const ICONS: Record<StepDoes, Parameters<typeof Icon>[0]["name"]> = {
  run: "agent",
  read: "spec",
  edit: "edit",
  search: "search",
  web: "search",
  fetch: "route",
  agent: "people",
  plan: "tray",
  think: "info",
  tool: "gear",
}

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

function Spin() {
  const now = useNow(1000)
  return <span key={Math.floor(now / 60_000)} className="v2-lead-spin" aria-hidden="true" />
}

function Since({ at }: { at: number }) {
  const now = useNow(1000)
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
      {running ? <Spin /> : <Icon name={thought ? "info" : ICONS[step.does]} size={13} />}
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

function Steps({ code, agent, steps, working }: { code: string; agent: string; steps: readonly Step[]; working: boolean }) {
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

function Told({ text }: { text: string }) {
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

function Now({ channel, person, doing }: { channel: Channel; person: Person; doing: AgentDoing | undefined }) {
  const now = useNow(1000)
  const line = nowLine(stateIn(channel, person), person, doing, now)
  const background = person.activity?.command?.kind === "waits"
  if (!line.busy && !line.trouble && !background) return null
  return (
    <p className={cx("v2-session-now", line.trouble && "is-needs")} data-aside="" aria-live="off">
      {line.busy && <Spin />}
      <span className="v2-step-words">{line.text}</span>
      {line.at && <span className="v2-step-end num">{tally(now - line.at)}</span>}
    </p>
  )
}

const noImage = () => {}

export function AgentSession({ channel, where, person, doing }: { channel: Channel; where: Where; person: Person; doing: AgentDoing | undefined }) {
  const [limit, setLimit] = useState(PAGE)
  const read = useSession(channel.code, person.name, limit)
  const working = doing?.working ?? false
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const [quoting, setQuoting] = useState<Quoting | null>(null)
  const replying = useMemo((): Replying => ({ quoting, set: setQuoting }), [quoting])
  const messages = useMemo(() => channel.messages.filter((m) => sameWhere(m.where, where) && !m.leftOut), [channel.messages, where])
  const blocks = useMemo(() => (read ? blocksOf(read.rows, messages, read.more) : []), [read, messages])
  const bySeq = useMemo(() => new Map(channel.messages.map((m) => [m.seq, m])), [channel.messages])
  const { scroller, content, spacer, stuck, remember, settle, toBottom, prepended } = useStick()
  const [far, setFar] = useState(false)
  const onMessage = useCallback((seq: number) => void (jumpTo(content.current, seq) || openMessage(channel.code, seq)), [content, channel.code])
  const mine = messages.findLast((m) => m.from === channel.you)?.seq
  const last = blocks.at(-1)
  const running = working && last?.kind === "steps" && last.steps.some((s) => s.kind === "tool" && s.state === "running")
  const ready = !!read
  useLayoutEffect(() => {
    if (ready) toBottom(false)
  }, [ready, mine, toBottom])
  const shownLimit = read?.limit
  const top = useRef(shownLimit)
  useLayoutEffect(() => {
    if (top.current !== undefined && top.current !== shownLimit) prepended()
    top.current = shownLimit
    settle()
  }, [shownLimit, blocks, prepended, settle])
  const onScroll = () => {
    remember()
    const box = scroller.current
    if (box) setFar(!stuck.current && box.scrollHeight - box.scrollTop - box.clientHeight > box.clientHeight / 2)
  }
  return (
    <ReplyContext.Provider value={replying}>
      <EditHere.Provider value="main">
        <div className="feed-wrap">
          <div className="feed" ref={scroller} onScroll={onScroll}>
            <div className="feed-list v2-session" ref={content}>
              {read?.more && (
                <button type="button" className="v2-step-more" onClick={() => setLimit((n) => n + PAGE * 2)}>
                  {t("v2.step.earlier")}
                </button>
              )}
              {read && blocks.length === 0 && <p className="v2-session-empty">{t("v2.step.empty")}</p>}
              {blocks.map((b, i) => {
                const prev = blocks[i - 1]
                const newDay = !sameDay(prev?.at ?? 0, b.at) && b.at > 0
                const seq = Math.floor(b.at)
                if (b.kind === "message") {
                  const pair = prev?.kind === "message" ? [prev.m, b.m] : [b.m]
                  return [
                    newDay && <Day key={`d:${b.key}`} at={b.at} />,
                    <MessageRow
                      key={b.key}
                      channel={channel}
                      m={b.m}
                      compact={compactAt(pair, pair.length - 1)}
                      names={names}
                      tasks={tasks}
                      quote={quoteOf(pair, pair.length - 1, bySeq)}
                      onQuote={onMessage}
                    />,
                  ]
                }
                return [
                  newDay && <Day key={`d:${b.key}`} at={b.at} />,
                  <div key={b.key} className={cx("v2-session-row", (b.kind === "steps" || b.row.kind === "prompt") && "is-steps")} data-seq={seq}>
                    {b.kind === "steps" ? (
                      <Steps code={channel.code} agent={person.name} steps={b.steps} working={working} />
                    ) : b.row.kind === "compacted" ? (
                      <p className="v2-session-note">{t("v2.step.compacted")}</p>
                    ) : b.row.kind === "failed" ? (
                      <p className="v2-session-note is-needs">{b.row.text}</p>
                    ) : b.row.kind === "prompt" ? (
                      <Told text={b.row.text} />
                    ) : (
                      <Body text={wrote(b.row.text)} seq={0} names={names} tasks={tasks} onImage={noImage} onMessage={onMessage} />
                    )}
                  </div>,
                ]
              })}
              {read && !running && <Now channel={channel} person={person} doing={doing} />}
            </div>
            <div className="feed-room" ref={spacer} aria-hidden="true" />
          </div>
          {far && (
            <button type="button" className="feed-jump" onClick={() => toBottom(true)}>
              {t("chat.conversation.jump.latest")}
              <span aria-hidden="true"> ↓</span>
            </button>
          )}
        </div>
        <Composer channel={channel} where={where} placeholder={t("v2.step.message", { name: shown(person) || nickname(channel, person.name) })} doc={null} />
      </EditHere.Provider>
    </ReplyContext.Provider>
  )
}

function Day({ at }: { at: number }) {
  return (
    <p className="day">
      <span>{day(at)}</span>
    </p>
  )
}
