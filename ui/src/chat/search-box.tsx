import "~/i18n/en/chat-later"
import DownloadSimpleGlyph from "@phosphor-icons/core/light/download-simple-light.svg"
import SparkleGlyph from "@phosphor-icons/core/light/sparkle-light.svg"
import { marks } from "@kiwi/core/search-marks.ts"
import { terms } from "@kiwi/core/search-rank.ts"
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react"

import "~/styles/search.css"
import { hitKey, hitSeq, hitText, loadedHit, MEANING_SHOWN, MEANING_SURE, meaningPool, messageIndex, searchHits, whereLabel, type Hit } from "~/chat/search-hits"
import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { cx, Dot, STATUS_WORDS } from "~/kit/bits"
import { GlyphIcon, Icon } from "~/kit/icons"
import { keysHint, mod } from "~/kit/keys"
import { meaningCan, searchMeaning, useTypesafeKey } from "~/live/meaning"
import { askWhatsNew, useFeature } from "~/whatsnew/features"
import { ago } from "~/kit/time"
import type { Channel, Message, OlderHit, OlderSearch, Where } from "~/model"
import { useActions, useGo } from "~/nav"
import { nickname } from "~/names"
import { TONES } from "~/tasks/tones"
import { wordsPlain } from "~/words"

export interface Places {
  of: (m: Pick<Message, "where" | "aside">) => Where
  name: (where: Where) => string | undefined
}

const AS_SAID: Places = { of: (m) => m.where, name: () => undefined }

const SETTLE_MS = 150
const OLDER_SHOWN = 30
const FETCH_HIT: Hit = { kind: "fetch" }
const MEANING_HIT: Hit = { kind: "meaning" }

type Pull = { asked: number; until?: number } | { failed: string }

type Meant = { query: string; state: "asking" | "done" | "failed"; hits: Hit[]; why?: "no-key" | "key-refused" | "unreachable" }

const real = (hit: Hit): boolean => hit.kind !== "fetch" && hit.kind !== "meaning"

const date = (at: number) => new Date(at).toLocaleDateString([], { month: "short", day: "numeric", ...(new Date(at).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) })

export interface Jump {
  m: Message
  terms: string[]
}

export interface Older {
  seq: number
  terms: string[]
}

function useSettled(value: string): string {
  const [settled, setSettled] = useState(value)
  const now = !value.trim()
  if (now && settled !== value) setSettled(value)
  useEffect(() => {
    if (now) return
    const timer = window.setTimeout(() => setSettled(value), SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [value, now])
  return now ? value : settled
}

function Marked({ text, wanted }: { text: string; wanted: string[] }) {
  return marks(text, wanted).map((s, i) =>
    s.hit ? (
      <mark key={i} className="search-mark">
        {s.text}
      </mark>
    ) : (
      s.text
    )
  )
}

export function SearchBox({
  channel,
  seed = "",
  focusAsk,
  onJump,
  places = AS_SAID,
  onOlder,
  onClose,
}: {
  channel: Channel
  seed?: string
  focusAsk: number
  onJump: (jump: Jump | null) => void
  places?: Places
  onOlder: (older: Older) => void
  onClose: () => void
}) {
  const go = useGo()
  const actions = useActions()
  const [query, setQuery] = useState(seed)
  const [focused, setFocused] = useState(true)
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  const settled = useSettled(query)
  const index = useMemo(() => messageIndex(channel), [channel])
  const recent = useMemo(() => searchHits(channel.tasks, index, settled), [channel.tasks, index, settled])
  const before = useMemo(() => channel.since ?? channel.messages.reduce((low, m) => (m.seq > 0 && m.seq < low ? m.seq : low), Number.MAX_SAFE_INTEGER), [channel.since, channel.messages])
  const [older, setOlder] = useState<{ query: string; found: OlderSearch } | null>(null)
  const [pull, setPull] = useState<Pull | null>(null)
  const [round, setRound] = useState(0)
  const [canMean] = useState(meaningCan)
  const meaningWanted = useFeature("meaning")
  const keyState = useTypesafeKey()
  const keyless = keyState !== null && !keyState.set
  const [meant, setMeant] = useState<Meant | null>(null)
  useEffect(() => {
    const q = settled.trim()
    if (!q) return
    let gone = false
    const settle = (found: OlderSearch) => {
      setOlder({ query: q, found })
      setPull((p) => (p && "until" in p && p.until !== undefined && p.until <= round ? null : p))
    }
    void actions.searchOlder(channel.code, q, before).then(
      (found: OlderSearch) => !gone && settle(found),
      () => !gone && settle({ state: "none", hits: [], more: null })
    )
    return () => {
      gone = true
    }
  }, [actions, channel.code, settled, before, round])
  const olderNow = older?.query === settled.trim() ? older.found : null
  const more = olderNow?.state !== "none" ? (olderNow?.more ?? null) : null
  const meantNow = meant?.query === settled.trim() ? meant : null
  const pool = useMemo(() => meaningPool(channel, olderNow?.hits ?? []), [channel, olderNow])
  const listing = useMemo(() => {
    const meantHits = meantNow?.state === "done" ? meantNow.hits : []
    const taken = new Set(meantHits.map(hitSeq))
    const seen = new Set(recent.flatMap((h) => (h.kind === "message" ? [h.m.seq] : [])))
    const olderHits = (olderNow?.hits ?? []).filter((o) => !seen.has(o.seq))
    const rest = [...recent, ...olderHits.slice(0, OLDER_SHOWN).map((o): Hit => ({ kind: "older", o }))].filter((h) => !taken.has(hitSeq(h)))
    const row = canMean && settled.trim() !== "" && meantHits.length === 0 && pool.items.length > 0 ? [MEANING_HIT] : []
    return { hits: [...row, ...meantHits, ...rest, ...(more ? [FETCH_HIT] : [])], meant: meantHits.length }
  }, [recent, olderNow, more, meantNow, canMean, settled, pool])
  const hits = listing.hits
  const view = useMemo(() => ({ hits, meant: listing.meant, older: olderNow, query: settled.trim() }), [hits, listing.meant, olderNow, settled])
  const waiting = settled.trim() !== "" && olderNow === null && !hits.some(real)
  const [kept, setKept] = useState(view)
  if (!waiting && kept !== view) setKept(view)
  const shown = waiting ? kept : view
  const found = shown.hits.filter(real).length
  const wanted = useMemo(() => terms(settled), [settled])
  const [hitsWere, setHitsWere] = useState(shown.hits)
  if (hitsWere !== shown.hits) {
    setHitsWere(shown.hits)
    setActive(Math.max(0, shown.hits.findIndex(real)))
  }
  const current = Math.min(active, Math.max(0, shown.hits.length - 1))
  const open = focused && settled.trim() !== ""
  const optionId = (i: number) => `${listId}-${i}`

  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" })
  }, [current, shown.hits])

  useEffect(() => {
    if (focusAsk) input.current?.focus()
  }, [focusAsk])

  const fetchOlder = () => {
    if (pull && "asked" in pull) return
    const next = round + 1
    setPull({ asked: 0 })
    void actions
      .fetchOlder(channel.code, (asked) => setPull({ asked }))
      .then(
        () => {
          setPull((p) => (p && "asked" in p ? { ...p, until: next } : p))
          setRound(next)
        },
        (err: unknown) => setPull({ failed: err instanceof Error ? err.message : String(err) })
      )
  }

  const askMeaning = () => {
    const q = settled.trim()
    if (!meaningWanted || keyless) return askWhatsNew()
    if (!q || meantNow?.state === "asking" || !pool.items.length) return
    setMeant({ query: q, state: "asking", hits: [] })
    const land = (next: Meant) => setMeant((m) => (m?.query === q ? next : m))
    void searchMeaning(q, pool.items).then(
      (out) =>
        land(
          "hits" in out
            ? {
                query: q,
                state: "done",
                hits: out.hits
                  .filter((s) => s.p >= MEANING_SURE)
                  .slice(0, MEANING_SHOWN)
                  .flatMap((s) => pool.hits.get(s.id) ?? []),
              }
            : { query: q, state: "failed", hits: [], why: out.failed }
        ),
      () => land({ query: q, state: "failed", hits: [], why: "unreachable" })
    )
  }

  const [loading, setLoading] = useState<{ o: OlderHit; terms: string[] } | null>(null)
  const shownHit = useRef<typeof loading>(null)
  const loaded = loading && loadedHit(channel, loading.o, places.of)
  useEffect(() => {
    if (!loading || !loaded || shownHit.current === loading) return
    shownHit.current = loading
    go({ to: "where", where: loaded.where, jump: true })
    onJump({ m: loaded.m, terms: loading.terms })
  }, [loading, loaded, go, onJump])

  const pick = (hit: Hit) => {
    setLoading(null)
    if (hit.kind === "fetch") return fetchOlder()
    if (hit.kind === "meaning") return askMeaning()
    setFocused(false)
    input.current?.blur()
    if (hit.kind === "task") {
      onJump(null)
      go({ to: "panel", panel: { kind: "task", task: hit.task.id } })
      return
    }
    const since = channel.since
    const at = hit.kind === "older" ? hit.o.seq : hit.m.seq
    if (since === undefined || at <= 0 || at >= since) {
      if (hit.kind === "older") {
        onJump(null)
        onOlder({ seq: at, terms: wanted })
        return
      }
      go({ to: "where", where: places.of(hit.m), jump: true })
      onJump({ m: hit.m, terms: wanted })
      return
    }
    onJump(null)
    void actions.earlierTo(channel.code, at).then((held) => {
      if (!held) return onOlder({ seq: at, terms: wanted })
      if (hit.kind === "older") return setLoading({ o: hit.o, terms: wanted })
      go({ to: "where", where: places.of(hit.m), jump: true })
      onJump({ m: hit.m, terms: wanted })
    })
  }

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (composing(e)) return
    if (e.key === "Escape") {
      e.preventDefault()
      onClose()
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      setFocused(true)
      if (shown.hits.length) setActive((current + (e.key === "ArrowDown" ? 1 : -1) + shown.hits.length) % shown.hits.length)
    } else if (e.key === "Enter") {
      e.preventDefault()
      if (canMean && mod(e)) return askMeaning()
      const hit = shown.hits[current]
      if (open && hit) pick(hit)
    }
  }

  const restAt = shown.meant + (shown.hits[0]?.kind === "meaning" ? 1 : 0)
  const firstMessage = shown.hits.findIndex((h, i) => i >= restAt && h.kind === "message")
  const firstOlder = shown.hits.findIndex((h, i) => i >= restAt && h.kind === "older")
  const olderMore = shown.older ? shown.older.hits.length - OLDER_SHOWN : 0
  const notes = (
    <>
      {olderMore > 0 && <p className="search-note">{t("chat.search.box.more.older", { count: olderMore })}</p>}
      {shown.older?.state === "indexing" && <p className="search-note">{t("chat.search.box.indexing")}</p>}
    </>
  )
  return (
    <div className="search">
      <div className="search-field" role="search">
        <Icon name="search" />
        <input
          ref={input}
          autoFocus
          className="search-input"
          autoComplete="off"
          spellCheck={false}
          placeholder={t("chat.search.box.placeholder")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setFocused(true)
            onJump(null)
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false)
            if (!query) onClose()
          }}
          onKeyDown={onKey}
          role="combobox"
          aria-label={t("chat.search.box.placeholder")}
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open && shown.hits.length ? optionId(current) : undefined}
        />
        {query !== "" && (
          <button
            type="button"
            className="search-clear"
            aria-label={t("chat.search.box.clear")}
            title={t("chat.search.box.clear")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setQuery("")
              onJump(null)
              input.current?.focus()
            }}
          >
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
      {open && (
        <div ref={listRef} id={listId} className="search-pop" role="listbox" aria-label={t("chat.search.box.results")}>
          {!waiting && found === 0 && shown.older?.state !== "indexing" && <p className="search-none">{t("chat.search.box.nothing", { query: shown.query })}</p>}
          {shown.hits.map((hit, i) => (
            <div key={hitKey(hit)}>
              {i === 0 && shown.meant > 0 && (
                <div className="search-heading" aria-hidden="true">
                  {t("chat.search.box.meaning.found")}
                </div>
              )}
              {i === restAt && hit.kind === "task" && (
                <div className="search-heading" aria-hidden="true">
                  {t("chat.search.box.tasks")}
                </div>
              )}
              {i === firstMessage && (
                <div className="search-heading" aria-hidden="true">
                  {t("chat.search.box.messages")}
                </div>
              )}
              {hit.kind === "fetch" && notes}
              {i === firstOlder && (
                <div className="search-heading" aria-hidden="true">
                  {t("chat.search.box.older", { count: shown.older?.hits.length ?? 0 })}
                </div>
              )}
              <div
                id={optionId(i)}
                className={cx("search-item", hit.kind === "fetch" && "is-fetch", i === current && "is-on")}
                role="option"
                aria-selected={i === current}
                onMouseMove={() => i !== current && setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(hit)}
              >
                {hit.kind === "fetch" ? (
                  <FetchRow pull={pull} since={more?.since ?? null} upTo={more?.upTo ?? 0} />
                ) : hit.kind === "meaning" ? (
                  <MeaningRow meant={meantNow} count={pool.items.length} off={!meaningWanted} keyless={keyless} />
                ) : hit.kind === "older" ? (
                  <span className="search-msg">
                    <span className="search-line">
                      <span className="search-who">
                        <Marked text={nickname(channel, hit.o.from)} wanted={wanted} />
                      </span>
                      <span className="search-where">{places.name(hit.o.where) ?? whereLabel(channel, hit.o.where)}</span>
                      <span className="search-when">{ago(hit.o.at)}</span>
                    </span>
                    <span className="search-text">
                      <Marked text={hitText(hit.o.text, wanted)} wanted={wanted} />
                    </span>
                  </span>
                ) : hit.kind === "task" ? (
                  <>
                    <Dot status={hit.task.status} />
                    <span className="search-id">T{hit.task.id}</span>
                    <span className="search-title">
                      <Marked text={wordsPlain(hit.task.title, channel.nicknames)} wanted={wanted} />
                    </span>
                    <span className="search-meta">
                      {hit.task.owner && `${nickname(channel, hit.task.owner)} · `}
                      <span className={TONES[hit.task.status]}>{STATUS_WORDS[hit.task.status]}</span>
                    </span>
                  </>
                ) : (
                  <span className="search-msg">
                    <span className="search-line">
                      <span className="search-who">
                        <Marked text={nickname(channel, hit.m.from)} wanted={wanted} />
                      </span>
                      <span className="search-where">{places.name(places.of(hit.m)) ?? whereLabel(channel, places.of(hit.m))}</span>
                      <span className="search-when">{ago(hit.m.at)}</span>
                    </span>
                    <span className="search-text">
                      <Marked text={hitText(wordsPlain(hit.m.text, channel.nicknames), wanted)} wanted={wanted} />
                    </span>
                  </span>
                )}
              </div>
            </div>
          ))}
          {!more && notes}
        </div>
      )}
    </div>
  )
}

function MeaningRow({ meant, count, off, keyless }: { meant: Meant | null; count: number; off: boolean; keyless: boolean }) {
  const asking = meant?.state === "asking"
  return (
    <span className="search-msg search-fetch" aria-busy={asking}>
      <span className="search-line">
        <GlyphIcon glyph={SparkleGlyph} size={14} />
        <span className="search-who">{asking ? t("chat.search.box.meaning.asking") : t("chat.search.box.meaning")}</span>
        <span className="search-when">{keysHint("↩")}</span>
      </span>
      <span className="search-text">
        {off
          ? t("chat.search.box.meaning.off")
          : keyless || meant?.why === "no-key"
            ? t("chat.search.box.meaning.no.key")
            : meant?.why === "key-refused"
              ? t("chat.search.box.meaning.refused")
              : meant?.state === "failed"
                ? t("chat.search.box.meaning.failed")
                : meant?.state === "done"
                  ? t("chat.search.box.meaning.none")
                  : t("chat.search.box.meaning.sends", { count })}
      </span>
    </span>
  )
}

function FetchRow({ pull, since, upTo }: { pull: Pull | null; since: number | null; upTo: number }) {
  const asked = pull && "asked" in pull ? pull.asked : null
  return (
    <span className="search-msg search-fetch" aria-busy={asked !== null}>
      <span className="search-line">
        <GlyphIcon glyph={DownloadSimpleGlyph} size={14} />
        <span className="search-who">{asked === null ? t("chat.search.box.search.older") : t("chat.search.box.fetching")}</span>
      </span>
      <span className="search-text">
        {asked !== null
          ? t("chat.search.box.progress", { asked, upTo })
          : pull && "failed" in pull
            ? t("chat.search.box.fetch.failed", { error: pull.failed })
            : since
              ? t("chat.search.box.fetches.since", { date: date(since), count: upTo })
              : t("chat.search.box.fetches", { count: upTo })}
      </span>
    </span>
  )
}
