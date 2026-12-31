import "~/i18n/en/v2"
import "~/i18n/en/specs"
import "~/styles/specs.css"

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"

import { MAX_SPEC_NOTE } from "@kiwi/core/protocol.ts"

import { chooseReply, composerKey } from "~/chat/drafts"
import { replyTo } from "~/chat/reply"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { MoreButton } from "~/kit/more-button"
import { ago } from "~/kit/time"
import { Title } from "~/kit/title"
import type { Channel, Spec, Where } from "~/model"
import { type SpecPart, useAct, useNav, useOpenToType } from "~/nav"
import { nickname, Shown } from "~/names"
import { SpecMark } from "~/specs/card"
import { cancelConfirm, openTasks, withTasks } from "~/specs/cancel"
import { SpecDiff, SpecDoc } from "~/specs/doc"
import { Inline } from "~/specs/inline"
import { Boxes, Progress } from "~/specs/progress"
import { freeCount, mirrorOf, stageLine, tasksOf } from "~/specs/read"
import {
  approving,
  holdSpecAction,
  holdSpecDelete,
  holdSpecSave,
  judging,
  specSaveOnItsWay,
  undoSpecAction,
  undoSpecSave,
  takeRestoredBackNote,
  takeReturnedEdit,
  useReturned,
  useSpecHold,
  useSpecPulse,
  useSpecSaveHold,
  type SpecHold,
  type SpecHoldKind,
  type ReturnedEdit,
} from "~/v2/spec-holds"
import { wordsPlain, wordsRaw, wrote } from "~/words"

type More = "work" | "text"

const MORE_OF: Record<SpecPart, More | null> = { spec: null, inside: "work", result: "work" }

const writerOf = (spec: Spec): string => (spec.changed ? spec.edited.by : (spec.editors[0] ?? spec.edited.by))

const HELD_COPY: Record<SpecHoldKind, () => string> = {
  approve: () => t("v2.specs.held.approve"),
  accept: () => t("v2.specs.held.accept"),
  back: () => t("v2.specs.held.back"),
  cancel: () => t("v2.specs.held.cancel"),
  delete: () => t("v2.specs.held.delete"),
}

function liveSpec(spec: Spec, savedText: string | null, holdKind: SpecHoldKind | null): Spec {
  let next = spec
  if (savedText !== null) {
    const heading = savedText
      .split("\n")
      .find((l) => l.startsWith("# "))
      ?.slice(2)
      .trim()
    next = { ...next, text: wrote(savedText), ...(heading ? { title: wrote(heading) } : {}) }
  }
  if (holdKind === "approve") return { ...next, stage: next.stage === "draft" ? "queued" : next.stage, changed: undefined }
  if (holdKind === "accept") return { ...next, stage: "accepted" }
  if (holdKind === "cancel" || holdKind === "delete") return { ...next, stage: "dropped" }
  return next
}

function HoldBar({ label, ms, tone, onUndo }: { label: string; ms: number; tone?: "live" | "danger"; onUndo: () => void }) {
  return (
    <div className={cx("v2-spec-hold", tone && `is-${tone}`)} role="status">
      <span className="v2-spec-fill" style={{ animationDuration: `${ms}ms` } as CSSProperties} aria-hidden="true" />
      <span className="v2-spec-hold-text">{label}</span>
      <button type="button" className="v2-spec-undo" onClick={onUndo}>
        {t("v2.agents.undo")}
      </button>
    </div>
  )
}

export function SpecPage({ channel, spec, tactile }: { channel: Channel; spec: Spec; tactile?: boolean }) {
  const { actions } = useAct()
  const nav = useNav()
  const here = useRef<number | null>(spec.ask)
  useEffect(() => {
    here.current = spec.ask
    return () => {
      here.current = null
    }
  }, [spec.ask])
  const [more, setMore] = useState<More | null>(MORE_OF[nav.part ?? "spec"])
  const [editing, setEditing] = useState(false)
  const [returned, setReturned] = useState<ReturnedEdit>()
  const opened = `${spec.ask}:${nav.part ?? "spec"}`
  const [seen, setSeen] = useState(opened)
  if (seen !== opened) {
    setSeen(opened)
    setMore(MORE_OF[nav.part ?? "spec"])
  }
  const activeHold = useSpecHold(channel.code, spec)
  const saveHold = useSpecSaveHold(channel.code, spec)
  const hold = tactile ? activeHold : null
  const saved = tactile ? saveHold : null
  const shown = tactile ? liveSpec(spec, saved?.text ?? null, hold?.meta.kind ?? null) : spec
  const line = stageLine(channel, shown)
  const mirror = mirrorOf(wordsRaw(shown.text))
  const work = tasksOf(channel, spec).filter((task) => !task.cancelled)
  const done = work.filter((task) => task.status === "done").length
  const markPop = useSpecPulse(hold?.meta.kind ?? shown.stage)
  const removing = hold?.meta.kind === "cancel" || hold?.meta.kind === "delete"
  const toggle = (to: More) => {
    setEditing(false)
    setMore(more === to ? null : to)
  }
  const giveEdit = useCallback((back: ReturnedEdit) => {
    setReturned(back)
    setMore("text")
    setEditing(true)
  }, [])
  useReturned(takeReturnedEdit, channel.code, spec, !!tactile && !editing && !saved && !removing && !spec.result, giveEdit)
  const onEditing = (on: boolean) => {
    setReturned(undefined)
    setEditing(on)
  }
  const edit = () => {
    if (specSaveOnItsWay(channel.code, spec)) return
    if (tactile) haptic("alignment")
    setReturned(undefined)
    setMore("text")
    setEditing(true)
  }
  const onSave = tactile
    ? (text: string, from: string) => holdSpecSave(channel.code, spec, text, from, t("v2.specs.held.saved"), (read, edited) => actions.writeSpec(channel.code, read, edited))
    : undefined
  const gateHolds = !!hold && (hold.meta.kind === "approve" || hold.meta.kind === "back" || (hold.meta.kind === "accept" && spec.stage === "delivered"))
  return (
    <div className={cx("spec-page", removing && "is-removing")}>
      <header className="spec-head">
        <h1 className="spec-title">
          <Title value={shown.title} />
        </h1>
        <span className="spec-head-end">
          {tactile && !spec.result && !editing && !removing && (
            <button type="button" className="btn is-quiet is-small v2-spec-edit-btn" onClick={edit}>
              <Icon name="edit" size={12} />
              {t("specs.page.edit")}
            </button>
          )}
          <SpecMenu channel={channel} spec={spec} onEdit={edit} tactile={tactile} stillHere={() => here.current === spec.ask} held={!!activeHold} />
        </span>
      </header>
      <p className="spec-sub">
        <span className={cx("spec-stage", hold?.meta.kind === "accept" ? "tone-live" : line.tone)}>
          <span className={cx("v2-spec-mark-wrap", tactile && markPop && "is-pop")}>
            <SpecMark spec={shown} channel={channel} />
          </span>
          {hold ? HELD_COPY[hold.meta.kind]() : line.word}
        </span>
        {!hold && (shown.stage === "queued" || shown.stage === "working") && !shown.changed && line.line && <span>{line.line}</span>}
        {spec.backs.length > 0 && <span>{spec.backs.length === 1 ? t("specs.page.sent.back.once") : t("specs.page.sent.back.times", { count: spec.backs.length })}</span>}
      </p>

      {hold && !gateHolds && (
        <div className="v2-spec-top-hold">
          <HoldBar
            label={HELD_COPY[hold.meta.kind]()}
            ms={hold.held.ms}
            tone={hold.meta.kind === "accept" ? "live" : removing ? "danger" : undefined}
            onUndo={() => undoSpecAction(channel.code, spec)}
          />
        </div>
      )}

      <blockquote className="mirror-words">
        {spec.words !== null && <Shown value={spec.words} />}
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
        <Boxes channel={channel} spec={shown} label={t("specs.mirror.done.when")} tactile={tactile} locked={!!hold} />
        {mirror.out.length > 0 && <MirrorRow label={t("specs.mirror.out")} items={mirror.out} />}
        {mirror.open.length > 0 && <MirrorRow label={t("specs.mirror.open")} items={mirror.open} tone="tone-decide" />}
      </section>

      {!removing && <Decide channel={channel} spec={spec} onChanges={() => setMore("text")} tactile={tactile} hold={gateHolds ? hold : null} />}

      {saved?.held && (
        <div className="v2-spec-save-hold">
          <HoldBar label={t("v2.specs.held.saved")} ms={saved.held.ms} onUndo={() => undoSpecSave(channel.code, spec)} />
        </div>
      )}

      <nav className="spec-links" aria-label={t("specs.mirror.more")}>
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
        {!tactile && more === "text" && !spec.result && !editing && (
          <button type="button" className="spec-parts-act" onClick={() => setEditing(true)}>
            <Icon name="edit" size={13} />
            {t("specs.page.edit")}
          </button>
        )}
      </nav>

      {more && (
        <div className={cx("spec-more", `is-${more}`)}>
          {more === "work" ? <Progress channel={channel} spec={spec} bare /> : <SpecDoc channel={channel} spec={shown} editing={editing} onEditing={onEditing} onSave={onSave} returned={returned} />}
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

function SpecMenu({ channel, spec, onEdit, tactile, stillHere, held }: { channel: Channel; spec: Spec; onEdit: () => void; tactile?: boolean; stillHere: () => boolean; held: boolean }) {
  const { actions, go } = useAct()
  const latest = useRef(spec)
  useEffect(() => {
    latest.current = spec
  }, [spec])
  const decide = (kind: "accept" | "cancel", held: string, verdict: "accepted" | "dropped") => {
    const { ask, born } = latest.current
    holdSpecAction({ kind, code: channel.code, ask, born, label: held }, judging(actions, channel.code, latest.current, verdict))
  }
  const label = t("specs.page.menu.label", { ask: String(spec.ask) })
  const withOpen = (first: string): string => withTasks(first, openTasks(channel, spec))
  if (spec.result && !spec.canJudge) return null
  if (tactile) {
    return (
      <MoreButton
        label={label}
        groups={() => [
          [
            ...(spec.result ? [] : [{ label: t("specs.page.edit"), run: onEdit }]),
            ...(!held && spec.canJudge && spec.approved && !spec.result && spec.stage !== "delivered"
              ? [
                  {
                    label: t("v2.specs.accept.now"),
                    run: () => decide("accept", t("v2.specs.held.accept"), "accepted"),
                  },
                ]
              : []),
            ...(held || spec.result || !spec.canJudge
              ? []
              : [
                  {
                    label: t("v2.specs.cancel"),
                    run: () => decide("cancel", t("v2.specs.held.cancel"), "dropped"),
                  },
                ]),
          ],
          spec.canJudge
            ? [
                {
                  label: t("v2.specs.delete"),
                  run: () =>
                    holdSpecDelete(
                      channel.code,
                      spec,
                      t("v2.specs.held.delete"),
                      () => actions.deleteSpec(channel.code, spec),
                      stillHere,
                      () => go({ to: "spec", ask: null })
                    ),
                },
              ]
            : [],
        ]}
      />
    )
  }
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
                  run: judging(actions, channel.code, spec, "accepted"),
                  confirm: { title: t("specs.result.early.ask", { title: wordsPlain(spec.title, channel.nicknames) }), sub: t("specs.result.early.sub"), yes: t("specs.result.early.yes") },
                },
              ]
            : []),
          ...(spec.result || !spec.canJudge
            ? []
            : [
                {
                  label: t("specs.page.cancel"),
                  run: () => void judging(actions, channel.code, latest.current, "dropped")(),
                  confirm: cancelConfirm(channel, spec),
                },
              ]),
        ],
        spec.canJudge
          ? [
              {
                label: t("specs.page.delete"),
                run: () => actions.deleteSpec(channel.code, spec),
                confirm: { title: t("specs.page.delete.title", { spec: label }), sub: withOpen(t("specs.page.delete.sub")), yes: t("specs.page.delete.yes") },
              },
            ]
          : [],
      ]}
    />
  )
}

function Decide({ channel, spec, onChanges, tactile, hold }: { channel: Channel; spec: Spec; onChanges: () => void; tactile?: boolean; hold?: SpecHold | null }) {
  const { actions } = useAct()
  const openToType = useOpenToType()
  const [say, setSay] = useState<"back" | null>(null)
  const [note, setNote] = useState("")
  const [showDiff, setShowDiff] = useState(true)
  const noteLength = note.trim().length
  const tooLong = noteLength > MAX_SPEC_NOTE
  const free = freeCount(channel)
  const judge = !!spec.canJudge
  const canSendBack = judge && !!spec.approved && spec.stage === "delivered"
  const askChange = () => {
    const where: Where = { kind: "room", room: "general" }
    const m = channel.messages.find((x) => x.seq === spec.ask)
    if (m && m.where.kind !== "dm") chooseReply(composerKey(channel.code, where), replyTo(m))
    openToType(channel.code, where)
  }
  const runApprove = () => {
    if (tactile) {
      holdSpecAction({ kind: "approve", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.approve") }, approving(actions, channel.code, spec))
      return
    }
    void approving(actions, channel.code, spec)()
  }
  const runAccept = () => {
    if (tactile) {
      holdSpecAction({ kind: "accept", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.accept") }, judging(actions, channel.code, spec, "accepted"))
      return
    }
    void judging(actions, channel.code, spec, "accepted")()
  }
  const runSendBack = () => {
    const trimmed = note.trim()
    if (!trimmed || tooLong) return
    if (tactile) {
      holdSpecAction({ kind: "back", code: channel.code, ask: spec.ask, born: spec.born, label: t("v2.specs.held.back"), note: trimmed }, judging(actions, channel.code, spec, "back", trimmed))
      setSay(null)
      setNote("")
      return
    }
    void judging(actions, channel.code, spec, "back", trimmed)()
    setSay(null)
    setNote("")
  }
  const restore = useCallback((restored: string) => {
    setNote((typed) => (typed.trim() && typed.trim() !== restored ? `${restored}\n\n${typed}` : restored))
    setSay("back")
  }, [])
  useReturned(takeRestoredBackNote, channel.code, spec, !hold && canSendBack, restore)
  if (hold) {
    return (
      <div className="spec-gate is-held">
        <HoldBar label={HELD_COPY[hold.meta.kind]()} ms={hold.held.ms} tone={hold.meta.kind === "accept" ? "live" : undefined} onUndo={() => undoSpecAction(channel.code, spec)} />
      </div>
    )
  }
  const approve = (primary: boolean) => (
    <button type="button" className={cx("btn", primary && "is-primary")} onClick={runApprove}>
      {t("specs.mirror.approve")}
    </button>
  )
  const off = (
    <button type="button" className="btn is-quiet" onClick={askChange}>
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
                {tactile && spec.approved ? (
                  <button
                    type="button"
                    className="spec-gate-link"
                    aria-expanded={showDiff}
                    onClick={() => {
                      haptic("alignment")
                      setShowDiff((was) => !was)
                    }}
                  >
                    {showDiff ? t("specs.doc.hide.changes") : t("specs.doc.show.changes")}
                  </button>
                ) : (
                  <button type="button" className="spec-gate-link" onClick={onChanges}>
                    {t("specs.mirror.see.changes")}
                  </button>
                )}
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
                    <button type="button" className="btn is-primary" onClick={runAccept}>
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
      {tactile && spec.changed && spec.approved && showDiff && (
        <div className="v2-spec-gate-diff">
          <SpecDiff before={wordsPlain(spec.approved.text, channel.nicknames)} after={wordsPlain(spec.text, channel.nicknames)} />
        </div>
      )}
      {say === "back" && canSendBack && (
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
            {tooLong && (
              <span className="tone-decide" role="status">
                {t("specs.result.back.too.long", { count: noteLength, max: MAX_SPEC_NOTE })}
              </span>
            )}
            <button type="button" className="btn is-quiet" onClick={() => setSay(null)}>
              {t("specs.result.cancel")}
            </button>
            <button type="button" className="btn is-primary" disabled={!noteLength || tooLong} onClick={runSendBack}>
              {t("specs.result.send.it.back")}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
