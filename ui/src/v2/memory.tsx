import "~/i18n/en/v2"
import { useEffect, useMemo, useRef, useState } from "react"
import { isTopic, MEMORY_MAX, summaryOf, topicOf, type MemoryNote } from "@kiwi/core/memory.ts"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { fold } from "~/kit/fold"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import type { Channel } from "~/model"
import { shown } from "~/names"
import { useApp } from "~/nav"
import { ago } from "~/kit/time"
import { composing } from "~/chat/send-keys"
import { useStillHere } from "~/kit/still-here"
import { DraftMoved } from "~/v2/draft-moved"
import { type Draft, drafts, movedOn, saveDraft, typedOver, unsaved, wordsIn } from "~/v2/kept-words"
import { NEW_NOTE, type NewNote, newNotes, noteField, notesOf, unsavedNotes } from "~/v2/unsaved-sections"

const SEARCH_FROM = 4

export const notesShown = (notes: readonly MemoryNote[], query: string): readonly MemoryNote[] => {
  const q = notes.length >= SEARCH_FROM ? fold(query.trim()) : ""
  return q ? notes.filter((n) => fold(`${n.topic}\n${n.text}`).includes(q)) : notes
}

type Refocus = { kind: "new" } | { kind: "note"; topic: string } | { kind: "gone"; topic: string; index: number }

export function withKept(notes: readonly MemoryNote[], waiting: readonly string[]): readonly MemoryNote[] {
  const here = new Set(notes.map((n) => n.topic))
  const gone = waiting.filter((topic) => !here.has(topic))
  return gone.length ? [...notes, ...gone.map((topic) => ({ topic, key: `memory.${topic}`, text: "", by: "", ts: 0 }))] : notes
}

const whoOf = (channel: Channel, name: string): string => shown(channel.people.find((p) => p.name === name) ?? { name })

export function MemoryPage({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const { code } = channel
  const can = channel.youOwn || !!channel.youTrusted
  const saved = useMemo(() => notesOf(channel.facts), [channel.facts])
  const kept = drafts.useIn(code)
  const waiting = can ? unsavedNotes(kept, saved) : []
  const notes = withKept(saved, waiting)
  const [open, setOpen] = useState<string | null>(() => notes.find((n) => waiting.includes(n.topic))?.topic ?? null)
  const [asked, setAdding] = useState(() => newNotes.get(code, NEW_NOTE) !== undefined)
  const adding = asked && can
  const [query, setQuery] = useState("")
  const shown = notesShown(notes, query)
  const root = useRef<HTMLDivElement>(null)
  const refocus = useRef<Refocus | null>(null)
  useEffect(() => {
    const want = refocus.current
    if (!want) return
    const at = document.activeElement
    if (at && at !== document.body && !root.current?.contains(at)) return void (refocus.current = null)
    const heads = [...(root.current?.querySelectorAll<HTMLElement>(".v2-mem-head") ?? [])]
    const add = root.current?.querySelector<HTMLElement>(".v2-mem-new") ?? null
    const index = (topic: string): number => shown.findIndex((n) => n.topic === topic)
    if (want.kind === "new") {
      if (!add) return
      add.focus()
    } else if (want.kind === "note") {
      const head = heads[index(want.topic)]
      if (!head) return
      head.focus()
    } else {
      const still = index(want.topic)
      if (still >= 0) return void heads[still]?.focus()
      const next = heads[want.index] ?? heads[want.index - 1] ?? add
      next?.focus()
    }
    refocus.current = null
  })
  // A note kept under an older plain key moves to memory.TOPIC when it's saved.
  const save = async (topic: string, text: string, was = ""): Promise<boolean> => {
    haptic("generic")
    const key = `memory.${topic}`
    if (!(await app.actions.setFact(code, key, text))) return false
    if (was && was !== key) void app.actions.clearFact(code, was)
    return true
  }
  const forget = async (note: MemoryNote) => {
    haptic("levelChange")
    refocus.current = { kind: "gone", topic: note.topic, index: shown.indexOf(note) }
    setOpen(null)
    const field = noteField(note.topic)
    const words = kept.get(field)
    if (saved.includes(note) && !(await app.actions.clearFact(code, note.key))) return
    if (drafts.get(code, field) === words) drafts.drop(code, field)
  }
  return (
    <div className="v2-mem" ref={root}>
      <div className="v2-mem-bar">
        {notes.length >= SEARCH_FROM && (
          <label className="v2-mem-search">
            <Icon name="search" size={13} />
            <input type="search" placeholder={t("v2.memory.search")} aria-label={t("v2.memory.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
        )}
        {can && !adding && (
          <button type="button" className="v2-mem-new" onClick={() => setAdding(true)}>
            <Icon name="plus" size={12} />
            <span>{t("v2.memory.new")}</span>
          </button>
        )}
      </div>
      {adding && (
        <NoteEditor
          code={code}
          taken={notes.map((n) => n.topic)}
          onCancel={() => {
            refocus.current = { kind: "new" }
            setAdding(false)
          }}
          onSave={save}
          onSaved={(topic) => {
            refocus.current = { kind: "note", topic }
            setAdding(false)
            setOpen(topic)
          }}
        />
      )}
      {notes.length === 0 && !adding ? (
        <div className="v2-mem-empty">
          <span className="v2-mem-glyph" aria-hidden="true">
            <Icon name="spec" size={18} />
          </span>
          <p className="v2-mem-empty-title">{t("v2.memory.empty")}</p>
          <p className="v2-mem-empty-sub">{t("v2.memory.empty.sub")}</p>
        </div>
      ) : (
        <ul className="v2-mem-list">
          {shown.map((n) => (
            <NoteRow
              key={n.topic}
              channel={channel}
              note={n}
              saved={saved.includes(n) ? n.text : undefined}
              draft={kept.get(noteField(n.topic))}
              open={open === n.topic}
              can={can}
              onToggle={() => setOpen(open === n.topic ? null : n.topic)}
              onSave={(text) => save(n.topic, text, n.key)}
              onForget={() => void forget(n)}
            />
          ))}
        </ul>
      )}
    </div>
  )
}

function NoteRow({
  channel,
  note,
  saved,
  draft: raw,
  open,
  can,
  onToggle,
  onSave,
  onForget,
}: {
  channel: Channel
  note: MemoryNote
  saved: string | undefined
  draft: Draft | undefined
  open: boolean
  can: boolean
  onToggle: () => void
  onSave: (text: string) => Promise<boolean>
  onForget: () => void
}) {
  const { code } = channel
  const field = noteField(note.topic)
  const draft = can ? unsaved(raw, saved) : undefined
  const moved = draft ? movedOn(draft, saved) : null
  const text = wordsIn(raw, saved)
  const [sure, setSure] = useState(false)
  const busy = !!raw?.saving
  const box = useRef<HTMLTextAreaElement>(null)
  const lines = note.text.split("\n").length
  return (
    <li className={cx("v2-mem-note", open && "is-open")}>
      <button type="button" className="v2-mem-head" aria-expanded={open} onClick={onToggle}>
        <span className="v2-mem-topic">{note.topic}</span>
        <span className="v2-mem-sum">{summaryOf(note.text)}</span>
        <span className="v2-mem-meta">{draft ? t("v2.kept.unsaved") : t("v2.memory.by", { who: whoOf(channel, note.by), time: ago(note.ts) })}</span>
        <Icon name={open ? "down" : "chevron"} size={11} />
      </button>
      {open && (
        <div
          className="v2-mem-body"
          onKeyDown={(e) => {
            if (e.key !== "Escape" || composing(e)) return
            e.preventDefault()
            e.stopPropagation()
            e.currentTarget.parentElement?.querySelector<HTMLElement>(".v2-mem-head")?.focus()
            onToggle()
          }}
        >
          {moved && (
            <DraftMoved
              how={moved}
              now={saved}
              onDrop={() => {
                if (moved === "gone") return onForget()
                drafts.drop(code, field)
                box.current?.focus()
              }}
            />
          )}
          {can ? (
            <textarea
              ref={box}
              readOnly={busy}
              className="v2-mem-text"
              rows={Math.min(18, Math.max(5, lines + 1))}
              maxLength={MEMORY_MAX}
              aria-label={t("v2.memory.edit", { topic: note.topic })}
              value={text}
              onChange={(e) => {
                const next = typedOver(raw, saved, e.target.value)
                if (next) drafts.keep(code, field, next)
                else drafts.drop(code, field)
              }}
            />
          ) : (
            <pre className="v2-mem-text is-read">{note.text}</pre>
          )}
          {can && (
            <div className="v2-mem-acts">
              <span className="v2-mem-count num">{t("v2.memory.count", { n: text.length, max: MEMORY_MAX })}</span>
              {moved === "gone" ? null : sure ? (
                <>
                  <button type="button" className="v2-rail-act" onClick={() => setSure(false)}>
                    {t("v2.memory.keep")}
                  </button>
                  <button type="button" className="v2-mem-danger" onClick={onForget}>
                    {t("v2.memory.forget.sure")}
                  </button>
                </>
              ) : (
                <button type="button" className="v2-rail-act" onClick={() => setSure(true)}>
                  {t("v2.memory.forget")}
                </button>
              )}
              <button type="button" className="v2-mem-save" disabled={!draft || !text.trim() || busy} onClick={() => draft && void saveDraft(code, field, draft, onSave)}>
                {t(moved ? "v2.kept.save.mine" : "v2.memory.save")}
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  )
}

function NoteEditor({
  code,
  taken,
  onCancel,
  onSave,
  onSaved,
}: {
  code: string
  taken: readonly string[]
  onCancel: () => void
  onSave: (topic: string, text: string) => Promise<boolean>
  onSaved: (topic: string) => void
}) {
  const kept = newNotes.useIn(code).get(NEW_NOTE)
  const { name, text, saving: busy = false } = kept ?? { name: "", text: "" }
  const here = useStillHere()
  const type = (next: NewNote) => (next.name || next.text ? newNotes.keep(code, NEW_NOTE, next) : newNotes.drop(code, NEW_NOTE))
  const topic = topicOf(name)
  const why = busy || !name.trim() ? null : !isTopic(topic) ? t("v2.memory.topic.bad") : taken.includes(topic) ? t("v2.memory.topic.taken") : null
  const ready = !busy && !!topic && !why && !!text.trim()
  const submit = async () => {
    if (!ready) return
    const sending: NewNote = { name, text, saving: true }
    newNotes.keep(code, NEW_NOTE, sending)
    const ok = await onSave(topic, text.trim())
    if (newNotes.get(code, NEW_NOTE) !== sending) return
    if (!ok) return newNotes.keep(code, NEW_NOTE, { name, text })
    newNotes.drop(code, NEW_NOTE)
    if (here.current) onSaved(topic)
  }
  return (
    <form
      className="v2-mem-note is-open is-new"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || composing(e)) return
        e.preventDefault()
        e.stopPropagation()
        onCancel()
      }}
    >
      <div className="v2-mem-body">
        <input
          className="v2-mem-name"
          autoFocus
          placeholder={t("v2.memory.topic.placeholder")}
          aria-label={t("v2.memory.topic")}
          aria-invalid={!!why}
          readOnly={busy}
          value={name}
          onChange={(e) => type({ name: e.target.value, text })}
        />
        {topic && topic !== name.trim() && !why && <p className="v2-route-empty">{t("v2.memory.topic.as", { topic })}</p>}
        {why && <p className="v2-route-empty">{why}</p>}
        <textarea
          className="v2-mem-text"
          rows={6}
          maxLength={MEMORY_MAX}
          placeholder={t("v2.memory.text.placeholder")}
          aria-label={t("v2.memory.text")}
          readOnly={busy}
          value={text}
          onChange={(e) => type({ name, text: e.target.value })}
        />
        <div className="v2-mem-acts">
          <span className="v2-grow" />
          <button type="button" className="v2-rail-act" onClick={() => (newNotes.drop(code, NEW_NOTE), onCancel())}>
            {t("v2.memory.cancel")}
          </button>
          <button type="submit" className="v2-mem-save" disabled={!ready}>
            {t("v2.memory.save")}
          </button>
        </div>
      </div>
    </form>
  )
}
