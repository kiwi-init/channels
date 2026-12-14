import "~/i18n/en/specs"
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react"

import { useNames, useTaskIds } from "~/chat/conversation"
import { Body } from "~/chat/body"
import { jumpTo } from "~/chat/reply"
import { type Words, wordsPlain, wordsRaw, wrote } from "~/words"
import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import type { Channel, Spec } from "~/model"
import { useAct } from "~/nav"
import { nickname } from "~/names"
import { quoteIn } from "~/specs/quote"
import { commentsOf, lineDiff, withoutBoxes } from "~/specs/read"
import { CommentBox } from "~/specs/comment-box"
import { openImage } from "~/specs/comment-item"
import { keysHint } from "~/kit/keys"
import { DiscardAsk, useDiscard } from "~/kit/discard"
import { openMessage } from "~/live/open-message"

const DIFF_CONTEXT = 1
const BLOCKS = "p, li, h1, h2, h3, h4, h5, h6, td, th, pre"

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

function anchorOf(blocks: HTMLElement[], quote: string): HTMLElement | undefined {
  const first = quote.split("\n")[0] ?? quote
  for (const q of [quote, first]) {
    const hits = blocks.filter((b) => quoteIn(b.textContent ?? "", q))
    if (hits.length) return hits.sort((a, b) => (a.textContent?.length ?? 0) - (b.textContent?.length ?? 0))[0]
  }
  return undefined
}

export function SpecDoc({
  channel,
  spec,
  editing,
  onEditing,
  onSave,
}: {
  channel: Channel
  spec: Spec
  editing: boolean
  onEditing: (on: boolean) => void
  onSave?: ((text: string) => void) | undefined
}) {
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const comments = commentsOf(channel, spec).filter((c) => c.quote && c.re === undefined)
  const doc = useRef<HTMLDivElement>(null)
  const [pop, setPop] = useState<{ text: string; top: number } | null>(null)
  const [draft, setDraft] = useState<{ quote: string } | null>(null)
  const [diff, setDiff] = useState(!!spec.changed)
  const key = `${wordsRaw(spec.text)}\n${comments.map((c) => `${c.m.seq}:${c.quote ?? ""}`).join("\n")}`

  useLayoutEffect(() => {
    const el = doc.current
    if (!el || editing) return
    const blocks = [...el.querySelectorAll<HTMLElement>(BLOCKS)]
    for (const b of blocks) delete b.dataset.anchor
    for (const c of commentsOf(channel, spec)) {
      if (!c.quote || c.re !== undefined) continue
      const hit = anchorOf(blocks, c.quote ?? "")
      if (hit) hit.dataset.anchor = hit.dataset.anchor ? `${hit.dataset.anchor} ${c.m.seq}` : String(c.m.seq)
    }
  }, [key, editing, diff, channel, spec])

  if (editing) return <Editor channel={channel} spec={spec} onDone={() => onEditing(false)} onSave={onSave} />

  const picked = () => {
    const el = doc.current
    const sel = window.getSelection()
    const text = sel?.toString().trim() ?? ""
    if (!el || !sel || !text || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return setPop(null)
    const rect = sel.getRangeAt(0).getBoundingClientRect()
    setPop({ text: text.slice(0, 400), top: rect.top - el.getBoundingClientRect().top })
  }

  const toComment = (e: MouseEvent<HTMLDivElement>) => {
    if (window.getSelection()?.toString().trim()) return
    const seq = Number((e.target as HTMLElement).closest<HTMLElement>("[data-anchor]")?.dataset.anchor?.split(" ")[0])
    if (seq) jumpTo(doc.current?.closest(".spec-page") ?? null, seq)
  }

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
      <div ref={doc} className={cx("spec-doc", comments.length > 0 && "has-lines")} onMouseUp={picked} onKeyUp={picked} onClick={toComment}>
        <Body text={shownText(spec)} seq={spec.ask} names={names} tasks={tasks} onImage={openImage} onMessage={(seq) => openMessage(channel.code, seq)} />
        {pop && (
          <button
            type="button"
            className="spec-pop"
            style={{ top: Math.max(0, pop.top - 40) }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setDraft({ quote: pop.text })
              setPop(null)
              window.getSelection()?.removeAllRanges()
            }}
          >
            {t("specs.doc.comment")}
          </button>
        )}
      </div>
      {draft && <CommentBox channel={channel} spec={spec} quote={draft.quote} onDone={() => setDraft(null)} />}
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

function Editor({ channel, spec, onDone, onSave }: { channel: Channel; spec: Spec; onDone: () => void; onSave?: ((text: string) => void) | undefined }) {
  const { actions } = useAct()
  const [text, setText] = useState(wordsRaw(spec.text))
  const [base] = useState(spec.v)
  const moved = spec.v !== base
  const save = () => {
    if (text.trim() && text.trim() !== wordsRaw(spec.text).trim()) {
      if (onSave) onSave(text)
      else actions.writeSpec(channel.code, spec.ask, text)
    }
    onDone()
  }
  const discard = useDiscard(text.trim() !== wordsRaw(spec.text).trim(), onDone)
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>) => {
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
