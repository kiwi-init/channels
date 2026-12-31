import "~/i18n/en/v2"
import { Fragment, use, useEffect, useMemo, useState, type ReactNode } from "react"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import { Body } from "~/chat/body"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { openMessage } from "~/live/open-message"
import { tally } from "~/v2/lead-state"
import { AgentNowContext, AgentRowsContext, type AgentRows } from "~/v2/agent-rows"
import { Now, Steps, Told } from "~/v2/session"
import { blocksOf, stretchesOf } from "~/v2/session-rows"
import { wrote } from "~/words"

const nothing = () => {}

export function AgentGap({ after, from, to, empty = null }: { after: string; from: number; to: number | null; empty?: ReactNode }) {
  const of = use(AgentRowsContext)
  const reach = of?.reach
  useEffect(() => {
    if (to !== null && from > 0) reach?.(from)
  }, [reach, from, to])
  const placed = of?.rows
  const stretches = useMemo(() => (placed ? stretchesOf(placed, from, to) : []), [placed, from, to])
  if (!of) return empty
  if (!of.ready) return null
  const first = of.rows[0]?.at
  const cut = of.more && (from === 0 || to === null) && first !== undefined && first > from && (to === null || first <= to)
  const running = stretches.at(-1)?.rows.at(-1)
  const now = to === null && !(of.working && running?.kind === "tool" && running.state === "running")
  return (
    <>
      {cut && (
        <button type="button" className="v2-step-more is-earlier" onClick={of.earlier}>
          {t("v2.step.earlier")}
        </button>
      )}
      {stretches.length === 0 && !of.working && empty}
      {stretches.map((s, i) => {
        const named = i === 0 && after !== of.agent
        if (s.kind === "fold") return <Past key={s.key} of={of} rows={s.rows} named={named} />
        return (
          <Fragment key={s.key}>
            {named && <p className="v2-session-by">{of.name}</p>}
            <Work of={of} rows={s.rows} />
          </Fragment>
        )
      })}
      {now && <Tail />}
    </>
  )
}

function Tail() {
  const now = use(AgentNowContext)
  return now && <Now channel={now.channel} person={now.person} doing={now.doing} />
}

function Past({ of, rows, named }: { of: AgentRows; rows: readonly SessionRow[]; named: boolean }) {
  const [open, setOpen] = useState(false)
  const tools = rows.filter((r) => r.kind === "tool")
  const first = tools[0]
  const last = tools.at(-1)
  return (
    <>
      <div className="v2-session-row is-steps">
        <div className={cx("v2-step", open && "is-open")}>
          <button type="button" className="v2-step-line" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
            <span className="v2-step-words">
              {named && `${of.name} · `}
              {tools.length ? t("v2.step.count", { count: tools.length }) : t("v2.step.notes", { count: rows.length })}
            </span>
            {first && last && <span className="v2-step-end num">{tally((last.ended ?? last.at) - first.at)}</span>}
            <span className="v2-step-turn" aria-hidden="true">
              <Icon name="forward" size={10} />
            </span>
          </button>
        </div>
      </div>
      {open && <Work of={of} rows={rows} />}
    </>
  )
}

function Work({ of, rows }: { of: AgentRows; rows: readonly SessionRow[] }) {
  const blocks = useMemo(() => blocksOf(rows), [rows])
  return blocks.map((b) => (
    <div key={b.key} className={cx("v2-session-row is-work", (b.kind === "steps" || b.row.kind === "prompt") && "is-steps")}>
      {b.kind === "steps" ? (
        <Steps code={of.code} agent={of.agent} steps={b.steps} working={of.working} />
      ) : b.row.kind === "compacted" ? (
        <p className="v2-session-note">{t("v2.step.compacted")}</p>
      ) : b.row.kind === "failed" ? (
        <p className="v2-session-note is-needs">{b.row.text}</p>
      ) : b.row.kind === "prompt" ? (
        <Told text={b.row.text} />
      ) : (
        <Body text={wrote(b.row.text)} seq={0} names={of.names} tasks={of.tasks} onImage={nothing} onMessage={(seq) => openMessage(of.code, seq)} />
      )}
    </div>
  ))
}
