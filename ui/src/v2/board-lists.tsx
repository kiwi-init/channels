import "~/i18n/en/v2"
import "~/i18n/en/specs"
import { useState, type ReactNode } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { ago, useNow } from "~/kit/time"
import { Title } from "~/kit/title"
import { openMessage } from "~/live/open-message"
import type { Channel, TaskStatus } from "~/model"
import { nickname } from "~/names"
import { useGo } from "~/nav"
import { stageWords } from "~/now"
import { moverTag } from "~/tasks/mover"
import { TASK_TICK_MS } from "~/tasks/tick"
import { boardDecisions, boardNeeds, boardTasks, type Decision } from "~/v2/board"

const SHOWN = 3

interface Listed {
  title: string
  rows: readonly ReactNode[]
  needs?: boolean
  action?: ReactNode
  note?: string | undefined
}

function List({ title, rows, needs, action, note }: Listed) {
  const [all, setAll] = useState(false)
  if (!rows.length && !note) return null
  return (
    <section className="v2-specs-group">
      <div className="v2-specs-group-head">
        <h2 className={cx(needs && "is-needs")}>
          {title}
          <span className="num">{rows.length}</span>
        </h2>
        {action}
      </div>
      <ul className="v2-spec-lines">{all ? rows : rows.slice(0, SHOWN)}</ul>
      {rows.length > SHOWN && (
        <button type="button" className="v2-board-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t("specs.view.show.fewer") : t("specs.view.show.more", { count: rows.length - SHOWN })}
        </button>
      )}
      {note && <p className="v2-board-note">{note}</p>}
    </section>
  )
}

function Line({ dot, title, meta, onOpen, children }: { dot: string; title: ReactNode; meta: ReactNode; onOpen: (() => void) | undefined; children?: ReactNode }) {
  const inside = (
    <>
      <span className={cx("v2-dot", dot)} aria-hidden="true" />
      <span className="v2-spec-line-text">
        <span className="v2-board-title">{title}</span>
        {children}
        <span className="v2-spec-line-meta">{meta}</span>
      </span>
    </>
  )
  return (
    <li className="v2-spec-line-item">
      {onOpen ? (
        <button type="button" className="v2-spec-line" onClick={onOpen}>
          {inside}
        </button>
      ) : (
        <div className="v2-spec-line is-still">{inside}</div>
      )}
    </li>
  )
}

export function BoardNeeds({ channel, specs, action }: { channel: Channel; specs: readonly ReactNode[]; action: ReactNode }) {
  const go = useGo()
  const asks = boardNeeds(channel).map((need) => (
    <Line
      key={need.id}
      dot="is-needs"
      title={need.text}
      meta={`${need.what} · ${ago(need.at)}`}
      onOpen={() => (need.task === undefined ? go({ to: "tab", tab: "needs" }) : go({ to: "task", task: need.task }))}
    />
  ))
  return <List title={t("v2.state.needs")} rows={[...specs, ...asks]} needs action={action} />
}

const DOTS: Readonly<Record<TaskStatus, string>> = { todo: "is-todo", doing: "is-working", review: "is-current", waiting: "is-needs", landing: "is-current", done: "is-todo" }

export function BoardOpen({ channel, specs }: { channel: Channel; specs: readonly ReactNode[] }) {
  const go = useGo()
  const now = useNow(TASK_TICK_MS)
  const tasks = boardTasks(channel).map((task) => {
    const owner = task.owner ? nickname(channel, task.owner) : t("v2.board.nobody")
    const meta = [owner, stageWords(task).text, moverTag(channel, task, now), ago(task.updatedAt)].filter(Boolean).join(" · ")
    return <Line key={task.id} dot={DOTS[task.status]} title={<Title value={task.title} />} meta={meta} onOpen={() => go({ to: "task", task: task.id })} />
  })
  return <List title={t("v2.board.open")} rows={[...specs, ...tasks]} />
}

export function BoardDecisions({ channel }: { channel: Channel }) {
  const go = useGo()
  const open = (to: Decision["opens"]) => {
    if (!to) return undefined
    return () => (to.to === "spec" ? go({ to: "spec", ask: to.ask, part: "spec" }) : void openMessage(channel.code, to.seq))
  }
  const rows = boardDecisions(channel).map((d) => (
    <Line key={d.id} dot="is-done" title={d.answer} meta={[d.by, ago(d.at), d.before].filter(Boolean).join(" · ")} onOpen={open(d.opens)}>
      <span className="v2-board-why">{[d.question, d.why].filter(Boolean).join(" ")}</span>
    </Line>
  ))
  return <List title={t("v2.board.decided")} rows={rows} note={channel.partial && t("v2.board.older")} />
}

export function BoardDone({ specs }: { specs: readonly ReactNode[] }) {
  return <List title={t("v2.specs.done")} rows={specs} />
}
