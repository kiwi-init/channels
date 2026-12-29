import { Fragment, use, useEffect, useMemo, useState } from "react"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import { Body } from "~/chat/body"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { tally } from "~/v2/lead-state"
import { LeadRowsContext, type LeadRows } from "~/v2/lead-rows"
import { Steps, Told } from "~/v2/session"
import { blocksOf, stretchesOf } from "~/v2/session-rows"
import { wrote } from "~/words"

const NO_NAMES: ReadonlyMap<string, string> = new Map()
const NO_TASKS: ReadonlySet<number> = new Set()
const nothing = () => {}

export function LeadGap({ after, from, to }: { after: string; from: number; to: number | null }) {
  const lead = use(LeadRowsContext)
  const reach = lead?.reach
  useEffect(() => {
    if (to !== null) reach?.(from)
  }, [reach, from, to])
  const placed = lead?.rows
  const stretches = useMemo(() => (placed ? stretchesOf(placed, from, to) : []), [placed, from, to])
  if (!lead) return null
  return stretches.map((s, i) => {
    const named = i === 0 && after !== lead.agent
    if (s.kind === "fold") return <Past key={s.key} lead={lead} rows={s.rows} named={named} />
    return (
      <Fragment key={s.key}>
        {named && <p className="v2-session-by">{lead.name}</p>}
        <Work lead={lead} rows={s.rows} />
      </Fragment>
    )
  })
}

function Past({ lead, rows, named }: { lead: LeadRows; rows: readonly SessionRow[]; named: boolean }) {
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
              {named && `${lead.name} · `}
              {tools.length ? t("v2.step.count", { count: tools.length }) : t("v2.step.notes", { count: rows.length })}
            </span>
            {first && last && <span className="v2-step-end num">{tally((last.ended ?? last.at) - first.at)}</span>}
            <span className="v2-step-turn" aria-hidden="true">
              <Icon name="forward" size={10} />
            </span>
          </button>
        </div>
      </div>
      {open && <Work lead={lead} rows={rows} />}
    </>
  )
}

function Work({ lead, rows }: { lead: LeadRows; rows: readonly SessionRow[] }) {
  const blocks = useMemo(() => blocksOf(rows, [], false), [rows])
  return blocks.map((b) =>
    b.kind === "message" ? null : (
      <div key={b.key} className={cx("v2-session-row is-lead", (b.kind === "steps" || b.row.kind === "prompt") && "is-steps")}>
        {b.kind === "steps" ? (
          <Steps code={lead.code} agent={lead.agent} steps={b.steps} working={lead.working} />
        ) : b.row.kind === "compacted" ? (
          <p className="v2-session-note">{t("v2.step.compacted")}</p>
        ) : b.row.kind === "failed" ? (
          <p className="v2-session-note is-needs">{b.row.text}</p>
        ) : b.row.kind === "prompt" ? (
          <Told text={b.row.text} />
        ) : (
          <Body text={wrote(b.row.text)} seq={0} names={NO_NAMES} tasks={NO_TASKS} onImage={nothing} onMessage={nothing} />
        )}
      </div>
    )
  )
}
