import { use, useEffect, useMemo, useState } from "react"

import { Body } from "~/chat/body"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { tally } from "~/v2/lead-state"
import { LeadRowsContext, type LeadRows } from "~/v2/lead-rows"
import { Steps } from "~/v2/session"
import { blocksOf, workBetween } from "~/v2/session-rows"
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
  const rows = useMemo(() => (lead ? workBetween(lead.rows, from, to, lead.working) : []), [lead, from, to])
  if (!lead || rows.length === 0) return null
  if (to === null)
    return (
      <>
        {after !== lead.agent && <p className="v2-session-by">{lead.name}</p>}
        <Work lead={lead} rows={rows} />
      </>
    )
  return <Past lead={lead} rows={rows} named={after !== lead.agent} />
}

function Past({ lead, rows, named }: { lead: LeadRows; rows: LeadRows["rows"]; named: boolean }) {
  const [open, setOpen] = useState(false)
  const tools = rows.filter((r) => r.kind === "tool")
  const first = tools[0]
  const last = tools.at(-1)
  if (!first || !last) return null
  return (
    <>
      <div className="v2-session-row is-steps">
        <div className={cx("v2-step", open && "is-open")}>
          <button type="button" className="v2-step-line" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
            <span className="v2-step-words">
              {named && `${lead.name} · `}
              {t("v2.step.count", { count: tools.length })}
            </span>
            <span className="v2-step-end num">{tally((last.ended ?? last.at) - first.at)}</span>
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

function Work({ lead, rows }: { lead: LeadRows; rows: LeadRows["rows"] }) {
  const blocks = useMemo(() => blocksOf(rows, [], false), [rows])
  return blocks.map((b) =>
    b.kind === "message" ? null : (
      <div key={b.key} className={cx("v2-session-row is-lead", b.kind === "steps" && "is-steps")}>
        {b.kind === "steps" ? (
          <Steps code={lead.code} agent={lead.agent} steps={b.steps} working={lead.working} />
        ) : b.row.kind === "failed" ? (
          <p className="v2-session-note is-needs">{b.row.text}</p>
        ) : b.row.kind === "text" ? (
          <Body text={wrote(b.row.text)} seq={0} names={NO_NAMES} tasks={NO_TASKS} onImage={nothing} onMessage={nothing} />
        ) : null}
      </div>
    )
  )
}
