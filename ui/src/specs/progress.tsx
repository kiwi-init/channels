import "~/i18n/en/v2"
import "~/i18n/en/specs"
import "~/styles/tasks.css"
import { useId, useState, type CSSProperties } from "react"

import { tickDoneWhen } from "@kiwi/core/state.ts"

import { PrChip } from "~/chat/cards"
import { DiffBar } from "~/github/parts"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { cx, Dot, statusWord } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import type { Channel, Spec, Task } from "~/model"
import { useAct } from "~/nav"
import { nickname, Shown } from "~/names"
import { Inline } from "~/specs/inline"
import { alarmsOf, boxesOf, tasksOf, type Alarm } from "~/specs/read"
import { applyBoxes, latestSpecText, toggleSpecBox, undoSpecBoxes, useSpecBoxesHold, useSpecPulse } from "~/v2/spec-holds"
import { wordsPlain, wordsRaw, wrote } from "~/words"

const ALARM_WORDS: Record<Alarm["kind"], Key> = {
  changed: "specs.inside.alarm.changed",
  red: "specs.inside.alarm.red",
  stuck: "specs.inside.alarm.stuck",
  circling: "specs.inside.alarm.circling",
}

const whyCancelled = (task: Task, nicknames: ReadonlyMap<string, string>): string => {
  const note = task.notes.at(-1)
  return note ? t("specs.result.cancelled.note", { note: wordsPlain(note.text, nicknames) }) : t("specs.result.cancelled")
}

export function Boxes({ channel, spec, label, tactile, locked }: { channel: Channel; spec: Spec; label?: string; tactile?: boolean; locked?: boolean }) {
  const { actions, now } = useAct()
  const held = useSpecBoxesHold(channel.code, spec.ask)
  const boxIds = useId()
  const shown = tactile && held ? { ...spec, text: wrote(applyBoxes(wordsRaw(spec.text), held.changes)) } : spec
  const boxes = boxesOf(shown)
  const ticked = boxes.filter((b) => b.done).length
  const allDone = boxes.length > 0 && ticked === boxes.length
  const celebrate = useSpecPulse(allDone ? "all" : "part")
  const canTick = !spec.result && !!spec.approved && !locked
  const tick = (text: string, on: boolean) => {
    if (tactile) {
      toggleSpecBox(
        channel.code,
        spec,
        text,
        on,
        t("specs.mirror.done.when"),
        () => latestSpecText(now, channel.code, spec),
        (nextText) => actions.writeSpec(channel.code, spec.ask, nextText)
      )
      return
    }
    const next = tickDoneWhen(wordsRaw(spec.text), text, on)
    if ("text" in next) actions.writeSpec(channel.code, spec.ask, next.text)
  }
  if (tactile) {
    return (
      <div className={cx("v2-boxes", allDone && "is-all-done")}>
        <div className="v2-boxes-head">
          <h2 className="progress-h">
            <span className="progress-h-name">{label ?? t("specs.result.done.when")}</span>
            {boxes.length > 0 && (
              <span className={cx("v2-boxes-count num", allDone && "is-done", celebrate && allDone && "is-pop")}>
                {ticked}/{boxes.length}
              </span>
            )}
          </h2>
          {held && (
            <button type="button" className="v2-boxes-undo" onClick={() => undoSpecBoxes(channel.code, spec.ask)}>
              <span className="v2-spec-fill" style={{ animationDuration: `${held.held.ms}ms` } as CSSProperties} aria-hidden="true" />
              <span className="v2-boxes-undo-label">{t("v2.agents.undo")}</span>
            </button>
          )}
        </div>
        {boxes.length > 0 && (
          <div className="v2-boxes-bar" aria-hidden="true">
            <span className={cx("v2-boxes-fill", allDone && "is-done")} style={{ transform: `scaleX(${ticked / boxes.length})` }} />
          </div>
        )}
        {boxes.length ? (
          <ul className="spec-boxes is-tactile">
            {boxes.map((b) => (
              <li key={b.text} className={cx(b.done && "is-done")}>
                {canTick ? (
                  <button
                    type="button"
                    className="v2-box-row"
                    role="checkbox"
                    aria-checked={b.done}
                    title={b.done ? t("specs.result.untick") : t("specs.result.tick")}
                    onClick={() => tick(b.text, !b.done)}
                  >
                    <span className="spec-box" aria-hidden="true" />
                    <span className="v2-box-text">
                      <Inline text={b.text} />
                    </span>
                  </button>
                ) : (
                  <div className="v2-box-row is-static">
                    <span className="spec-box" aria-hidden="true" />
                    <span className="v2-box-text">
                      <Inline text={b.text} />
                    </span>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="inside-none">{t("specs.result.no.boxes")}</p>
        )}
      </div>
    )
  }
  return (
    <>
      <h2 className="progress-h">
        <span className="progress-h-name">{label ?? t("specs.result.done.when")}</span>
        {boxes.length > 0 && (
          <span className="num">
            {ticked}/{boxes.length}
          </span>
        )}
      </h2>
      {boxes.length ? (
        <ul className="spec-boxes">
          {boxes.map((b, i) => (
            <li key={b.text} className={cx(b.done && "is-done")}>
              <button
                type="button"
                className="spec-box-btn"
                role="checkbox"
                aria-checked={b.done}
                aria-labelledby={`${boxIds}-${i}`}
                disabled={!!spec.result || !spec.approved}
                title={b.done ? t("specs.result.untick") : t("specs.result.tick")}
                onClick={() => tick(b.text, !b.done)}
              >
                <span className="spec-box" aria-hidden="true" />
              </button>
              <span id={`${boxIds}-${i}`}>
                <Inline text={b.text} />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="inside-none">{t("specs.result.no.boxes")}</p>
      )}
    </>
  )
}

export function Progress({ channel, spec, bare }: { channel: Channel; spec: Spec; bare?: boolean }) {
  const { go } = useAct()
  const tasks = tasksOf(channel, spec)
  const alarms = alarmsOf(channel, spec).filter((a) => a.kind !== "changed")
  const kept = tasks.filter((task) => !task.cancelled)
  const done = kept.filter((task) => task.status === "done").length
  const prs = kept.flatMap((task) => (task.pr ? [task.pr] : []))
  const adds = prs.reduce((n, p) => n + (p.additions ?? 0), 0)
  const dels = prs.reduce((n, p) => n + (p.deletions ?? 0), 0)
  const files = prs.reduce((n, p) => n + (p.files ?? 0), 0)
  const merged = prs.filter((p) => p.state === "merged").length
  return (
    <section id="spec-progress" className="spec-progress" aria-label={t("specs.inside.work")}>
      {spec.result && (
        <p className="progress-outcome">
          {spec.result.auto
            ? t("specs.result.closed.by.itself", { when: ago(spec.result.at) })
            : t(spec.result.verdict === "accepted" ? "specs.result.accepted.by" : "specs.result.dropped.by", { who: nickname(channel, spec.result.by), when: ago(spec.result.at) })}
          {spec.result.note && <span className="progress-note"> {t("specs.result.note", { note: wordsPlain(spec.result.note, channel.nicknames) })}</span>}
        </p>
      )}

      {alarms.map((a) => (
        <p key={`${a.kind}-${a.task ?? 0}`} className={cx("inside-alarm", `is-${a.kind}`)}>
          <span className="inside-alarm-kind">{t(ALARM_WORDS[a.kind])}</span>
          <span>{a.text}</span>
          {a.task !== undefined && (
            <button type="button" className="btn is-quiet is-small" onClick={() => go({ to: "task", task: a.task! })}>
              {t("specs.inside.open.task", { task: String(a.task) })}
            </button>
          )}
        </p>
      ))}

      {tasks.length > 0 && (
        <>
          <h2 className="progress-h">
            {!bare && (
              <>
                <span className="progress-h-name">{t("specs.inside.work")}</span>
                <span className="num">
                  {done}/{kept.length}
                </span>
              </>
            )}
            {prs.length > 0 && (
              <span className="result-size num">
                {t("specs.result.size", { merged, total: prs.length, files })}
                <span className="tone-live">+{adds}</span> <span className="tone-alert">−{dels}</span>
                <DiffBar additions={adds} deletions={dels} />
              </span>
            )}
          </h2>
          <ul className="inside-tasks">
            {tasks.map((task) => {
              const reviewer = task.rounds.find((r) => r.result === "approved")?.judge
              return (
                <li key={task.id}>
                  <button type="button" className={cx("inside-task", task.cancelled && "is-cancelled")} onClick={() => go({ to: "task", task: task.id })}>
                    <Dot status={task.cancelled ? "todo" : task.status} />
                    <span className="inside-task-title">
                      <Shown value={task.title} />
                    </span>
                    <span className="inside-task-meta num">
                      {task.owner && <span>{nickname(channel, task.owner)}</span>}
                      {task.cancelled ? <span>{whyCancelled(task, channel.nicknames)}</span> : task.status === "waiting" && <span className="tone-decide">{statusWord(task)}</span>}
                      {reviewer && <span>{t("specs.result.reviewed.by", { who: nickname(channel, reviewer) })}</span>}
                    </span>
                  </button>
                  {task.pr && <PrChip pr={task.pr} />}
                </li>
              )
            })}
          </ul>
        </>
      )}
      {spec.approved && !spec.result && !spec.changed && <AddStep channel={channel} spec={spec} />}

      {spec.backs.length > 0 && (
        <ul className="result-tried" aria-label={t("specs.result.tried.label")}>
          {spec.backs.map((b) => (
            <li key={b.at}>
              {t("specs.result.sent.back.by", { who: nickname(channel, b.by), when: ago(b.at) })}{" "}
              <span className="dimmer">
                “<Shown value={b.note} />”
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function AddStep({ channel, spec }: { channel: Channel; spec: Spec }) {
  const { actions } = useAct()
  const [title, setTitle] = useState("")
  return (
    <form
      className="board-new inside-add"
      onSubmit={(e) => {
        e.preventDefault()
        const text = title.trim()
        if (!text) return
        actions.addTask(channel.code, spec.ask, text)
        setTitle("")
      }}
    >
      <Icon name="plus" />
      <input className="board-new-input" value={title} aria-label={t("specs.inside.add.task")} placeholder={t("specs.inside.add.task")} onChange={(e) => setTitle(e.target.value)} />
      <button type="submit" className="btn is-small" disabled={!title.trim()}>
        {t("specs.inside.add")}
      </button>
    </form>
  )
}
