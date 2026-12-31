import "~/i18n/en/specs"
import { useState, type KeyboardEvent } from "react"

import { useNames, useTaskIds } from "~/chat/conversation"
import { Body } from "~/chat/body"
import { composing } from "~/chat/send-keys"
import { type Words, wordsPlain, wordsRaw, wrote } from "~/words"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import type { Channel, Spec } from "~/model"
import { useAct } from "~/nav"
import { nickname } from "~/names"
import { carryBoxes, sameWords } from "~/specs/boxes"
import { lineDiff, withoutBoxes } from "~/specs/read"
import { viewImage as openImage } from "~/chat/image-view"
import { keysHint } from "~/kit/keys"
import { DiscardAsk, useDiscard } from "~/kit/discard"
import { openMessage } from "~/live/open-message"
import type { ReturnedEdit } from "~/v2/spec-holds"

const DIFF_CONTEXT = 1

function shownText(spec: Spec): Words {
  const lines = wordsRaw(spec.text).split("\n")
  const first = lines.findIndex((l) => l.trim() !== "")
  const body =
    first >= 0 && /^#\s+/.test(lines[first]!) && lines[first]!.replace(/^#\s+/, "").trim() === wordsRaw(spec.title)
      ? lines
          .slice(first + 1)
          .join("\n")
          .trim()
      : wordsRaw(spec.text)
  return wrote(withoutBoxes(body))
}

export function SpecDoc({
  channel,
  spec,
  editing,
  onEditing,
  onSave,
  returned,
}: {
  channel: Channel
  spec: Spec
  editing: boolean
  onEditing: (on: boolean) => void
  onSave?: ((text: string, from: string) => boolean) | undefined
  returned?: ReturnedEdit | undefined
}) {
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const [diff, setDiff] = useState(!!spec.changed)

  if (editing) return <Editor channel={channel} spec={spec} onDone={() => onEditing(false)} onSave={onSave} returned={returned} />

  return (
    <div className="spec-doc-wrap">
      {spec.changed && spec.approved && (
        <div className="spec-diff-bar">
          <button type="button" className="btn is-quiet is-small" aria-expanded={diff} onClick={() => setDiff(!diff)}>
            {diff ? t("specs.doc.hide.changes") : t("specs.doc.show.changes")}
          </button>
        </div>
      )}
      {diff && spec.approved && <SpecDiff before={wordsPlain(spec.approved.text, channel.nicknames)} after={wordsPlain(spec.text, channel.nicknames)} />}
      <div className="spec-doc">
        <Body text={shownText(spec)} seq={spec.ask} names={names} tasks={tasks} onImage={openImage} onMessage={(seq) => openMessage(channel.code, seq)} />
      </div>
    </div>
  )
}

export function SpecDiff({ before, after }: { before: string; after: string }) {
  const [whole, setWhole] = useState(false)
  const lines = lineDiff(before, after)
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - DIFF_CONTEXT), i + DIFF_CONTEXT + 1).some((l) => l.kind !== "same"))
  const rows: ({ kind: "line"; i: number } | { kind: "gap"; from: number; n: number })[] = []
  lines.forEach((_, i) => {
    if (whole || near[i]) return void rows.push({ kind: "line", i })
    const last = rows.at(-1)
    if (last?.kind === "gap") last.n += 1
    else rows.push({ kind: "gap", from: i, n: 1 })
  })
  return (
    <ol className="spec-diff" aria-label={t("specs.doc.diff.label")}>
      {rows.map((r) => {
        if (r.kind === "gap")
          return (
            <li key={`gap-${r.from}`} className="spec-diff-line is-gap">
              <button type="button" className="spec-diff-gap" onClick={() => setWhole(true)}>
                {t("specs.doc.unchanged", { count: r.n })}
              </button>
            </li>
          )
        const l = lines[r.i]!
        return (
          <li key={r.i} className={cx("spec-diff-line", `is-${l.kind}`)}>
            <span className="spec-diff-sign" aria-hidden="true">
              {l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}
            </span>
            <span className="spec-diff-text">{l.text || " "}</span>
          </li>
        )
      })}
    </ol>
  )
}

function Editor({
  channel,
  spec,
  onDone,
  onSave,
  returned,
}: {
  channel: Channel
  spec: Spec
  onDone: () => void
  onSave?: ((text: string, from: string) => boolean) | undefined
  returned?: ReturnedEdit | undefined
}) {
  const { actions } = useAct()
  const now = wordsRaw(spec.text)
  const [opened] = useState(now)
  const [text, setText] = useState(returned ? (carryBoxes(returned.base, now, returned.text) ?? returned.text) : now)
  const [base] = useState(returned?.v ?? spec.v)
  const moved = spec.v !== base
  const save = () => {
    if (text.trim() && text.trim() !== wordsRaw(spec.text).trim()) {
      const from = sameWords(opened, now) ? opened : now
      if (onSave && !onSave(text, from)) return
      if (!onSave) void actions.writeSpec(channel.code, { ask: spec.ask, born: spec.born, text: wrote(from) }, text)
    }
    onDone()
  }
  const discard = useDiscard(text.trim() !== wordsRaw(spec.text).trim(), onDone)
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing(e)) return
    if (e.key.toLowerCase() === "s" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      save()
    }
    if (e.key === "Escape") {
      e.preventDefault()
      discard.leave()
    }
  }
  return (
    <div className="spec-editor">
      <div className="spec-editor-bar">
        <span className="spec-editor-hint">{t("specs.doc.editor.hint", { keys: keysHint("S") })}</span>
        {moved && <span className="tone-decide spec-editor-moved">{t("specs.doc.editor.moved", { who: nickname(channel, spec.edited.by) })}</span>}
        {discard.asking && <DiscardAsk onKeep={discard.keep} onDiscard={onDone} />}
        <button type="button" className="btn is-quiet" onClick={onDone}>
          {t("specs.doc.cancel")}
        </button>
        <button type="button" className="btn is-primary" disabled={!text.trim()} onClick={save}>
          {t("specs.doc.save")}
        </button>
      </div>
      <textarea className="textarea spec-source" value={text} spellCheck autoFocus aria-label={t("specs.doc.source")} onChange={(e) => setText(e.target.value)} onKeyDown={keys} />
    </div>
  )
}
