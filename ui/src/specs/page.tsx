import "~/i18n/en/specs"
import "~/styles/specs.css"

import { useState, type ReactNode } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { MoreButton } from "~/kit/more-button"
import { ago } from "~/kit/time"
import { Title } from "~/kit/title"
import type { Channel, Spec } from "~/model"
import { type SpecPart, useAct, useNav } from "~/nav"
import { nickname, Shown } from "~/names"
import { SpecMark } from "~/specs/card"
import { cancelConfirm, openTasks, withTasks } from "~/specs/cancel"
import { CommentBox } from "~/specs/comment-box"
import { SpecDoc } from "~/specs/doc"
import { ForkFromHere } from "~/specs/fork"
import { Inline } from "~/specs/inline"
import { Boxes, Progress } from "~/specs/progress"
import { chatOf, freeCount, mirrorOf, stageLine, tasksOf } from "~/specs/read"
import { Talk } from "~/specs/talk"
import { wordsPlain, wordsRaw } from "~/words"

type More = "chat" | "work" | "text"

const MORE_OF: Record<SpecPart, More | null> = { spec: null, inside: "chat", result: "work" }

const writerOf = (spec: Spec): string => (spec.changed ? spec.edited.by : (spec.editors[0] ?? spec.edited.by))

export function SpecPage({ channel, spec }: { channel: Channel; spec: Spec }) {
  const nav = useNav()
  const [more, setMore] = useState<More | null>(MORE_OF[nav.part ?? "spec"])
  const [editing, setEditing] = useState(false)
  const opened = `${spec.ask}:${nav.part ?? "spec"}`
  const [seen, setSeen] = useState(opened)
  if (seen !== opened) {
    setSeen(opened)
    setMore(MORE_OF[nav.part ?? "spec"])
  }
  const line = stageLine(channel, spec)
  const mirror = mirrorOf(wordsRaw(spec.text))
  const talk = chatOf(channel, spec).length
  const work = tasksOf(channel, spec).filter((task) => !task.cancelled)
  const done = work.filter((task) => task.status === "done").length
  const toggle = (to: More) => {
    setEditing(false)
    setMore(more === to ? null : to)
  }
  const edit = () => {
    setMore("text")
    setEditing(true)
  }
  return (
    <div className="spec-page">
      <header className="spec-head">
        <h1 className="spec-title">
          <Title value={spec.title} />
        </h1>
        <span className="spec-head-end">
          <ForkFromHere channel={channel} spec={spec} />
          <SpecMenu channel={channel} spec={spec} onEdit={edit} />
        </span>
      </header>
      <p className="spec-sub">
        <span className={cx("spec-stage", line.tone)}>
          <SpecMark spec={spec} channel={channel} />
          {line.word}
        </span>
        {(spec.stage === "queued" || spec.stage === "working") && !spec.changed && line.line && <span>{line.line}</span>}
        {spec.backs.length > 0 && <span>{spec.backs.length === 1 ? t("specs.page.sent.back.once") : t("specs.page.sent.back.times", { count: spec.backs.length })}</span>}
      </p>

      <blockquote className="mirror-words">
        <Shown value={spec.words} />
        <cite>
          {t("specs.page.asked.by", { who: nickname(channel, spec.by), when: ago(spec.at) })}
          {spec.approved && !spec.changed && ` · ${t("specs.page.approved.by", { who: nickname(channel, spec.approved.by), when: ago(spec.approved.at) })}`}
        </cite>
      </blockquote>

      <section className="mirror-got" aria-label={t("specs.mirror.understood", { who: nickname(channel, writerOf(spec)) })}>
        {mirror.why && (
          <>
            <h2 className="mirror-h">{t("specs.mirror.understood", { who: nickname(channel, writerOf(spec)) })}</h2>
            <p className="mirror-why">
              <Inline text={mirror.why} />
            </p>
          </>
        )}
        <Boxes channel={channel} spec={spec} label={t("specs.mirror.done.when")} />
        {mirror.out.length > 0 && <MirrorRow label={t("specs.mirror.out")} items={mirror.out} />}
        {mirror.open.length > 0 && <MirrorRow label={t("specs.mirror.open")} items={mirror.open} tone="tone-decide" />}
      </section>

      <Decide channel={channel} spec={spec} onChanges={() => setMore("text")} />

      <nav className="spec-links" aria-label={t("specs.mirror.more")}>
        <button type="button" aria-expanded={more === "chat"} onClick={() => toggle("chat")}>
          {t("specs.page.inside")}
          {talk > 0 && <span className="num">{talk}</span>}
        </button>
        {work.length > 0 && (
          <button type="button" aria-expanded={more === "work"} onClick={() => toggle("work")}>
            {t("specs.inside.work")}
            <span className="num">
              {done}/{work.length}
            </span>
          </button>
        )}
        <button type="button" aria-expanded={more === "text"} onClick={() => toggle("text")}>
          {t("specs.mirror.full")}
        </button>
        {more === "text" && !spec.result && !editing && (
          <button type="button" className="spec-parts-act" onClick={() => setEditing(true)}>
            <Icon name="edit" size={13} />
            {t("specs.page.edit")}
          </button>
        )}
      </nav>

      {more && (
        <div className={cx("spec-more", `is-${more}`)}>
          {more === "chat" ? (
            <>
              <Talk channel={channel} spec={spec} />
              {!spec.result && <CommentBox channel={channel} spec={spec} placeholder={t("specs.chat.placeholder")} />}
            </>
          ) : more === "work" ? (
            <Progress channel={channel} spec={spec} bare />
          ) : (
            <SpecDoc channel={channel} spec={spec} editing={editing} onEditing={setEditing} />
          )}
        </div>
      )}
    </div>
  )
}

function MirrorRow({ label, items, tone }: { label: string; items: string[]; tone?: string }) {
  return (
    <div className="mirror-row">
      <span className={cx("mirror-k", tone)}>{label}</span>
      <ul className="mirror-items">
        {items.map((item) => (
          <li key={item}>
            <Inline text={item} />
          </li>
        ))}
      </ul>
    </div>
  )
}

function SpecMenu({ channel, spec, onEdit }: { channel: Channel; spec: Spec; onEdit: () => void }) {
  const { actions } = useAct()
  const label = t("specs.page.menu.label", { ask: String(spec.ask) })
  const withOpen = (first: string): string => withTasks(first, openTasks(channel, spec))
  if (spec.result && !spec.canJudge) return null
  return (
    <MoreButton
      label={label}
      groups={() => [
        [
          ...(spec.result ? [] : [{ label: t("specs.page.edit"), run: onEdit }]),
          ...(spec.canJudge && spec.approved && !spec.result && spec.stage !== "delivered"
            ? [
                {
                  label: t("specs.page.accept.now"),
                  run: () => actions.judgeSpec(channel.code, spec.ask, "accepted"),
                  confirm: { title: t("specs.result.early.ask", { title: wordsPlain(spec.title, channel.nicknames) }), sub: t("specs.result.early.sub"), yes: t("specs.result.early.yes") },
                },
              ]
            : []),
          ...(spec.result || !spec.canJudge
            ? []
            : [
                {
                  label: t("specs.page.cancel"),
                  run: () => actions.judgeSpec(channel.code, spec.ask, "dropped"),
                  confirm: cancelConfirm(channel, spec),
                },
              ]),
        ],
        spec.canJudge
          ? [
              {
                label: t("specs.page.delete"),
                run: () => actions.deleteSpec(channel.code, spec.ask),
                confirm: { title: t("specs.page.delete.title", { spec: label }), sub: withOpen(t("specs.page.delete.sub")), yes: t("specs.page.delete.yes") },
              },
            ]
          : [],
      ]}
    />
  )
}

function Decide({ channel, spec, onChanges }: { channel: Channel; spec: Spec; onChanges: () => void }) {
  const { actions } = useAct()
  const [say, setSay] = useState<"off" | "back" | null>(null)
  const [note, setNote] = useState("")
  const free = freeCount(channel)
  const judge = !!spec.canJudge
  const writer = nickname(channel, writerOf(spec))
  const approve = (primary: boolean) => (
    <button type="button" className={cx("btn", primary && "is-primary")} onClick={() => actions.approveSpec(channel.code, spec.ask, spec.v)}>
      {t("specs.mirror.approve")}
    </button>
  )
  const off = (
    <button type="button" className="btn is-quiet" aria-expanded={say === "off"} onClick={() => setSay(say === "off" ? null : "off")}>
      {t("specs.mirror.off")}
    </button>
  )
  const outcome = spec.result
    ? spec.result.auto
      ? t("specs.result.closed.by.itself", { when: ago(spec.result.at) })
      : t(spec.result.verdict === "accepted" ? "specs.result.accepted.by" : "specs.result.dropped.by", { who: nickname(channel, spec.result.by), when: ago(spec.result.at) })
    : null
  const [tone, head, sub, acts]: [string, string, ReactNode, ReactNode] = outcome
    ? ["is-done", outcome, spec.result?.note ? t("specs.result.note", { note: wordsPlain(spec.result.note, channel.nicknames) }) : null, null]
    : spec.stage === "draft" && !spec.ready
      ? [
          "is-draft is-not-ready",
          t("specs.page.gate.not.ready"),
          t("specs.page.gate.not.ready.sub"),
          judge && (
            <>
              {off}
              {approve(false)}
            </>
          ),
        ]
      : spec.stage === "draft"
        ? [
            "is-draft",
            judge ? t("specs.page.gate.approve") : t("specs.page.gate.waiting", { who: nickname(channel, spec.by) }),
            `${t("specs.page.gate.ready.by", { who: nickname(channel, spec.ready!.by), v: String(spec.ready!.v) })}${free > 0 ? ` · ${t("specs.page.gate.free", { count: free })}` : ""}`,
            judge && (
              <>
                {off}
                {approve(true)}
              </>
            ),
          ]
        : spec.changed
          ? [
              "is-changed",
              t("specs.page.gate.changed", { who: nickname(channel, spec.edited.by), approver: nickname(channel, spec.approved?.by ?? spec.by) }),
              <>
                {t("specs.page.gate.changed.sub")}{" "}
                <button type="button" className="spec-gate-link" onClick={onChanges}>
                  {t("specs.mirror.see.changes")}
                </button>
              </>,
              judge && (
                <>
                  {off}
                  {approve(true)}
                </>
              ),
            ]
          : spec.stage === "delivered"
            ? [
                "is-delivered",
                t("specs.page.gate.delivered"),
                judge ? null : t("specs.page.gate.verdict", { who: nickname(channel, spec.by) }),
                judge && (
                  <>
                    <button type="button" className="btn is-quiet" aria-expanded={say === "back"} onClick={() => setSay(say === "back" ? null : "back")}>
                      {t("specs.result.send.back")}
                    </button>
                    <button type="button" className="btn is-primary" onClick={() => actions.judgeSpec(channel.code, spec.ask, "accepted")}>
                      {t("specs.result.accept")}
                    </button>
                  </>
                ),
              ]
            : ["", "", null, null]
  if (!head) return null
  return (
    <div className={cx("spec-gate", tone)}>
      <div className="spec-gate-row">
        <div className="spec-gate-text">
          <p className="spec-gate-head">{head}</p>
          {sub && <p className="spec-gate-sub num">{sub}</p>}
        </div>
        {acts && <div className="spec-gate-acts">{acts}</div>}
      </div>
      {say === "off" && (
        <div className="spec-gate-say">
          <CommentBox channel={channel} spec={spec} autoFocus placeholder={t("specs.mirror.off.placeholder", { who: writer })} onSent={() => setSay(null)} />
        </div>
      )}
      {say === "back" && (
        <div className="result-back">
          <textarea
            className="textarea"
            rows={3}
            value={note}
            autoFocus
            placeholder={t("specs.result.back.placeholder")}
            aria-label={t("specs.result.back.label")}
            onChange={(e) => setNote(e.target.value)}
          />
          <div className="result-actions">
            <button type="button" className="btn is-quiet" onClick={() => setSay(null)}>
              {t("specs.result.cancel")}
            </button>
            <button
              type="button"
              className="btn is-primary"
              disabled={!note.trim()}
              onClick={() => {
                actions.judgeSpec(channel.code, spec.ask, "back", note)
                setSay(null)
                setNote("")
              }}
            >
              {t("specs.result.send.it.back")}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
