import { useEffect, useMemo, useRef, useState } from "react"
import { isTopic, MEMORY_MAX, memoryOf, summaryOf, topicOf, type MemoryNote } from "@kiwi/core/memory.ts"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { fold } from "~/kit/fold"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import type { Channel } from "~/model"
import { shown } from "~/names"
import { useApp } from "~/nav"
import { ago } from "~/kit/time"

const SEARCH_FROM = 4

export const notesShown = (notes: readonly MemoryNote[], query: string): readonly MemoryNote[] => {
  const q = notes.length >= SEARCH_FROM ? fold(query.trim()) : ""
  return q ? notes.filter((n) => fold(`${n.topic}\n${n.text}`).includes(q)) : notes
}

type Refocus = { kind: "new" } | { kind: "note"; topic: string } | { kind: "gone"; topic: string; index: number }

const whoOf = (channel: Channel, name: string): string => shown(channel.people.find((p) => p.name === name) ?? { name })

export function MemoryPage({ channel }: { channel: Channel }) {
  const { app } = useApp()
  const notes = useMemo(() => memoryOf(new Map((channel.facts ?? []).map((f) => [f.key, { value: f.value, by: f.by, ts: f.at }]))), [channel.facts])
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [query, setQuery] = useState("")
  const can = channel.youOwn || !!channel.youTrusted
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
  const save = (topic: string, text: string, was = "") => {
    haptic("generic")
    const key = `memory.${topic}`
    app.actions.setFact(channel.code, key, text)
    if (was && was != key) app.actions.clearFact(channel.code, was)
  }
  const forget = (note: MemoryNote) => {
    haptic("levelChange")
    refocus.current = { kind: "gone", topic: note.topic, index: shown.indexOf(note) }
    app.actions.clearFact(channel.code, note.key)
    setOpen(null)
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
          taken={notes.map((n) => n.topic)}
          onCancel={() => {
            refocus.current = { kind: "new" }
            setAdding(false)
          }}
          onSave={(topic, text) => {
            save(topic, text)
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
              open={open === n.topic}
              can={can}
              onToggle={() => setOpen(open === n.topic ? null : n.topic)}
              onSave={(text) => save(n.topic, text, n.key)}
              onForget={() => forget(n)}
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
  open,
  can,
  onToggle,
  onSave,
  onForget,
}: {
  channel: Channel
  note: MemoryNote
  open: boolean
  can: boolean
  onToggle: () => void
  onSave: (text: string) => void
  onForget: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [sure, setSure] = useState(false)
  const text = draft ?? note.text
  const changed = text.trim() !== note.text.trim()
  const lines = note.text.split("\n").length
  return (
    <li className={cx("v2-mem-note", open && "is-open")}>
      <button type="button" className="v2-mem-head" aria-expanded={open} onClick={onToggle}>
        <span className="v2-mem-topic">{note.topic}</span>
        <span className="v2-mem-sum">{summaryOf(note.text)}</span>
        <span className="v2-mem-meta">{t("v2.memory.by", { who: whoOf(channel, note.by), time: ago(note.ts) })}</span>
        <Icon name={open ? "down" : "chevron"} size={11} />
      </button>
      {open && (
        <div
          className="v2-mem-body"
          onKeyDown={(e) => {
            if (e.key !== "Escape") return
            e.preventDefault()
            e.stopPropagation()
            e.currentTarget.parentElement?.querySelector<HTMLElement>(".v2-mem-head")?.focus()
            onToggle()
          }}
        >
          {can ? (
            <textarea
              className="v2-mem-text"
              rows={Math.min(18, Math.max(5, lines + 1))}
              maxLength={MEMORY_MAX}
              aria-label={t("v2.memory.edit", { topic: note.topic })}
              value={text}
              onChange={(e) => setDraft(e.target.value === note.text ? null : e.target.value)}
            />
          ) : (
            <pre className="v2-mem-text is-read">{note.text}</pre>
          )}
          {can && (
            <div className="v2-mem-acts">
              <span className="v2-mem-count num">{t("v2.memory.count", { n: text.length, max: MEMORY_MAX })}</span>
              {sure ? (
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
              <button type="button" className="v2-mem-save" disabled={!changed || !text.trim()} onClick={() => (onSave(text.trim()), setDraft(null))}>
                {t("v2.memory.save")}
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  )
}

function NoteEditor({ taken, onCancel, onSave }: { taken: readonly string[]; onCancel: () => void; onSave: (topic: string, text: string) => void }) {
  const [name, setName] = useState("")
  const [text, setText] = useState("")
  const topic = topicOf(name)
  const why = !name.trim() ? null : !isTopic(topic) ? t("v2.memory.topic.bad") : taken.includes(topic) ? t("v2.memory.topic.taken") : null
  const ready = !!topic && !why && !!text.trim()
  return (
    <form
      className="v2-mem-note is-open is-new"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) onSave(topic, text.trim())
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return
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
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {topic && topic !== name.trim() && !why && <p className="v2-route-empty">{t("v2.memory.topic.as", { topic })}</p>}
        {why && <p className="v2-route-empty">{why}</p>}
        <textarea
          className="v2-mem-text"
          rows={6}
          maxLength={MEMORY_MAX}
          placeholder={t("v2.memory.text.placeholder")}
          aria-label={t("v2.memory.text")}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="v2-mem-acts">
          <span className="v2-grow" />
          <button type="button" className="v2-rail-act" onClick={onCancel}>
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
