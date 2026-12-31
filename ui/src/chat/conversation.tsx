import "~/i18n/en/chat-view"
import { type ComponentType, Fragment, type ReactNode, startTransition, Suspense, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import { useHold } from "~/chat/whole"
import { Composer, type Draft } from "~/chat/composer"
import { docOf } from "~/chat/doc-of"
import { EditHere } from "~/chat/editing"
import { FlatFeed, replyNextAt } from "~/chat/flat"
import { showActivity } from "~/chat/activity"
import { splitUpdates } from "~/chat/split-updates"
import { foldText, leftOutRun, runFirst, withLeftOut } from "~/chat/left-out"
import { docFeeds, EMPTY_FEED, keptFeed, withDocMedia, withLines } from "~/chat/doc/finished"
import { arrivals, docLines, inFeed, postedBlocks } from "~/chat/doc/posted"
import { chatterLine, chatterRuns, type ChatterRun } from "~/chat/chatter"
import { MessageRow } from "~/chat/message"
import { KeepPlace } from "~/chat/keep-place"
import { useStick } from "~/chat/stick"
import { linked } from "~/chat/linked"
import { replyTaken, replyWaiting } from "~/chat/reply-next"
import { flash, jumpTo, ReplyContext, replyTo, useReplying, type Quoting, type Replying } from "~/chat/reply"
import type { Jump } from "~/chat/search-box"
import { paintHits } from "~/chat/search-paint"
import { t } from "~/i18n/i18n"
import { Loading } from "~/kit/bits"
import { land } from "~/kit/glide"
import { later } from "~/kit/later"
import { day, sameDay } from "~/kit/time"
import type { Channel, Message, Person, Where } from "~/model"
import { liveOf, workingIn } from "~/doing"
import { sameWhere, useGo, useActions, useNav, useChannelHere } from "~/nav"
import { keepSpot, spotAt, spotKey, type Spot } from "~/places"
import { between, nickname, shown } from "~/names"
import { wordsRaw } from "~/words"
import { openMessage } from "~/live/open-message"
import { markOnce } from "@kiwi/channel/marks.ts"
import { personGo } from "~/person-go"
import { Wait } from "~/kit/wait"
import { FeedRevealed } from "~/chat/revealed"
import { docViewNow, loadDocView } from "~/chat/doc/load"

const HistoryFold = later(() => import("~/chat/compact").then((m) => m.HistoryFold))
const ProposalCard = later(() => import("~/chat/compact").then((m) => m.ProposalCard))
const LiveThreadDoc = later(loadDocView)
const QuotePick = later(() => import("~/chat/quote-pick").then((m) => m.QuotePick))
const HoldBanner = later(() => import("~/chat/feed-notes").then((m) => m.HoldBanner))
const Start = later(() => import("~/chat/feed-notes").then((m) => m.Start))

const GROUP_MS = 5 * 60_000
const TAIL = 100
const FIRST = 50
const MORE = 40
const CAP = 160
const PREFETCH = 120
const HOLD = 240
const DRY_PAGES = 3
const REACH_WAIT_MS = 600
const QUIET_MS = 120
const HAND_MS = 1000
const STILL_MS = 150
const WHOLE_MS = 1000

type Gap = ComponentType<{ after: string; from: number; to: number | null; empty?: ReactNode }>

export interface Also {
  has: (m: Message) => boolean
  seen: (m: Message) => number | undefined
}

interface Span {
  top: number | null
  bottom: number | null
}

function rowKeys(list: readonly Message[]): (string | number)[] {
  const seen = new Set<string>()
  return list.map((m) => {
    if (!m.block || seen.has(m.block)) return m.seq
    seen.add(m.block)
    return `b:${m.block}`
  })
}

function spanOf(list: Message[], from: number, to: number): Span {
  return { top: list[Math.max(0, from)]?.seq ?? null, bottom: to >= list.length ? null : (list[to - 1]?.seq ?? null) }
}

function around(list: Message[], at: number): Span {
  const from = Math.max(0, Math.min(list.length - TAIL, at - 20))
  return spanOf(list, from, Math.min(list.length, from + CAP))
}

export function useNames(channel: Channel): ReadonlyMap<string, string> {
  return channel.nicknames
}

export function useTaskIds(channel: Channel): ReadonlySet<number> {
  const list = channel.tasks
  const key = useMemo(() => list.map((t) => t.id).join(","), [list])
  return useMemo(() => new Set(key ? key.split(",").map(Number) : []), [key])
}

export function compactAt(list: Message[], i: number): boolean {
  const m = list[i]
  const prev = list[i - 1]
  if (!m || !prev) return false
  return (
    prev.from === m.from &&
    !prev.system &&
    !m.system &&
    !prev.ask &&
    !prev.leftOut &&
    !m.leftOut &&
    (!m.said || m.said.tone === "quiet") &&
    !(prev.inThread !== undefined && m.inThread === undefined) &&
    m.at - prev.at < GROUP_MS &&
    sameDay(prev.at, m.at)
  )
}

export function quoteOf(list: Message[], i: number, bySeq: ReadonlyMap<number, Message>, root?: number): Message | number | undefined {
  const m = list[i]
  if (!m || m.system) return undefined
  const target = m.replyTo ?? (m.inThread !== root ? m.inThread : undefined)
  if (target === undefined || list[i - 1]?.seq === target) return undefined
  return bySeq.get(target) ?? target
}

function spotIn(box: HTMLElement, list: HTMLElement): Spot | null {
  const rows = list.querySelectorAll<HTMLElement>(":scope > [data-seq]")
  const top = box.getBoundingClientRect().top
  let lo = 0
  let hi = rows.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((rows[mid]?.getBoundingClientRect().bottom ?? 0) > top) hi = mid
    else lo = mid + 1
  }
  const row = rows[lo]
  const seq = Number(row?.dataset.seq)
  return row && Number.isSafeInteger(seq) ? { seq, offset: Math.round(row.getBoundingClientRect().top - top) } : null
}

function rowAt(box: HTMLElement, list: readonly Message[], at: number): HTMLElement | null {
  for (let i = at; i >= Math.max(0, at - MORE); i--) {
    const row = box.querySelector<HTMLElement>(`:scope > [data-seq="${list[i]?.seq}"]`)
    if (row) return row
  }
  return null
}

function keepFrom(box: HTMLElement, rows: HTMLElement, list: readonly Message[], start: number, wanted: number): { from: number; row: HTMLElement; tall: number } | null {
  const room = Math.min(box.scrollHeight - box.scrollTop - box.clientHeight, box.scrollTop - box.clientHeight) - 1
  const head = rows.getBoundingClientRect().top
  const at = new Map<number, number>()
  for (let i = start; i <= wanted; i++) {
    const seq = list[i]?.seq
    if (seq !== undefined) at.set(seq, i)
  }
  const shown = rows.querySelectorAll<HTMLElement>(":scope > [data-seq]")
  let low = -1
  let high = shown.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    const row = shown[mid]
    if (row && at.has(Number(row.dataset.seq)) && row.getBoundingClientRect().top - head < room) low = mid
    else high = mid - 1
  }
  const row = shown[low]
  const from = at.get(Number(row?.dataset.seq))
  return row && from !== undefined && from > start ? { from, row, tall: row.getBoundingClientRect().top - head } : null
}

const seenOf = (channel: Channel, where: Where): number | undefined =>
  where.kind === "room" ? channel.rooms.find((r) => r.id === where.room)?.seen : where.kind === "dm" ? channel.directs.find((d) => d.with === where.with)?.seen : undefined

export const shows = (where: Where, also: Also | null, m: Message): boolean => sameWhere(m.where, where) || !!also?.has(m)

export function unreadIn(channel: Channel, where: Where, also: Also | null): (m: Message) => boolean {
  const here = seenOf(channel, where) ?? Number.POSITIVE_INFINITY
  const listed = where.kind === "room" ? channel.rooms.find((r) => r.id === where.room)?.fresh : undefined
  const fresh = listed && new Set(listed)
  const readTo = (m: Message) => (sameWhere(m.where, where) ? here : (also?.seen(m) ?? Number.POSITIVE_INFINITY))
  return (m) => shows(where, also, m) && (fresh && sameWhere(m.where, where) ? fresh.has(m.seq) : m.seq > readTo(m)) && m.from !== channel.you && !m.system && !m.leftOut
}

function firstUnreadIn(channel: Channel, where: Where, also: Also | null, flat: boolean): number | undefined {
  const unread = unreadIn(channel, where, also)
  return channel.messages.find((m) => unread(m) && (flat || m.inThread === undefined))?.seq
}

function reachFor(channel: Channel, where: Where, also: Also | null, spot: Spot | null, jumping: boolean, flat: boolean): number | null {
  const since = channel.since
  if (since === undefined || jumping || channel.loading) return null
  if (spot) return spot.seq < since ? spot.seq : null
  const unread = firstUnreadIn(channel, where, also, flat)
  return unread !== undefined && unread < since ? unread : null
}

export function Conversation({
  channel,
  jump,
  placeholder,
  keep,
  also = null,
  quiet,
  flat = false,
  deck,
  gap,
}: {
  channel: Channel
  jump: Jump | null
  placeholder?: string
  keep?: (m: Message) => boolean
  also?: Also | null
  quiet?: boolean
  flat?: boolean
  deck?: (draft: Draft) => ReactNode
  gap?: Gap
}) {
  const nav = useNav()
  const actions = useActions()
  const where: Where = nav.where
  const key = spotKey(channel.code, where)
  const spot = nav.restore !== undefined ? nav.restore : spotAt(key)
  const here = jump && shows(where, also, jump.m) ? jump : null
  const target = reachFor(channel, where, also, spot, !!here, flat)
  const visit = `${key}\n${nav.visit}`
  const [reached, setReached] = useState<string | null>(null)
  const earlierTo = actions.earlierTo
  const code = channel.code
  useEffect(() => {
    if (target === null) return
    let live = true
    const done = () => {
      if (live) setReached(visit)
    }
    const late = window.setTimeout(done, REACH_WAIT_MS)
    void earlierTo(code, target).then(done)
    return () => {
      live = false
      window.clearTimeout(late)
    }
  }, [target, visit, code, earlierTo])
  const waiting = target !== null && reached !== visit
  const [reply, setReply] = useState<{ key: string; quoting: Quoting } | null>(() => {
    const m = channel.messages.find((x) => x.seq === replyWaiting(code))
    return m && !also?.has(m) ? { key, quoting: replyTo(m) } : null
  })
  useEffect(() => replyTaken(code), [code])
  const replying = useMemo((): Replying => {
    const here = reply?.key === key ? reply : null
    return { quoting: here?.quoting ?? null, chosen: here, set: (quoting) => setReply(quoting ? { key, quoting } : null) }
  }, [reply, key])
  const doc = docOf(channel, where)
  const placeName =
    where.kind === "room"
      ? `#${channel.rooms.find((r) => r.id === where.room)?.name ?? where.room}`
      : where.kind === "dm"
        ? nickname(channel, where.with)
        : where.kind === "theirs"
          ? between(channel, where.between)
          : `T${where.task}`

  return (
    <FlatFeed.Provider value={flat}>
      <ReplyContext.Provider value={replying}>
        <EditHere.Provider value="main">
          {channel.hold && (
            <Suspense fallback={null}>
              <HoldBanner channel={channel} hold={channel.hold} />
            </Suspense>
          )}
          {waiting ? (
            <div className="feed-wrap">
              <div className="feed" />
            </div>
          ) : (
            <Feed
              key={`${key}\n${nav.visit}\n${channel.loading ? "loading" : "ready"}`}
              channel={channel}
              where={where}
              spot={spot}
              jump={here}
              doc={doc}
              keep={keep}
              also={also}
              quiet={quiet}
              gap={gap}
            />
          )}
          {where.kind === "theirs" ? (
            <ReadOnly channel={channel} between={where.between} />
          ) : (
            <Composer channel={channel} where={where} placeholder={placeholder ?? t("chat.conversation.message.place", { place: placeName })} doc={doc} deck={deck} />
          )}
        </EditHere.Provider>
      </ReplyContext.Provider>
    </FlatFeed.Provider>
  )
}

function Feed({
  channel,
  where,
  spot,
  jump,
  doc,
  keep,
  also,
  quiet,
  gap: Gap,
}: {
  channel: Channel
  where: Where
  spot: Spot | null
  jump: Jump | null
  doc: string | null
  keep?: ((m: Message) => boolean) | undefined
  also: Also | null
  quiet?: boolean | undefined
  gap?: Gap | undefined
}) {
  const actions = useActions()
  const since = channel.since
  const specAsks = useMemo(() => new Set((channel.specs ?? []).map((s) => s.ask)), [channel.specs])
  const feeds = useSyncExternalStore(docFeeds.subscribe, docFeeds.get)
  const keptLines = doc ? channel.docLines?.[doc] : undefined
  const kept = useMemo(() => (keptLines ? keptFeed(keptLines) : EMPTY_FEED), [keptLines])
  const raw = useMemo(() => {
    const fromDoc = doc ? (feeds.get(`${channel.code}\n${doc}`) ?? kept) : EMPTY_FEED
    const feed = withLeftOut(
      channel.messages
        .filter((m) => (since === undefined || m.seq < 0 || m.seq >= since) && shows(where, also, m) && inFeed(m, !!doc) && (!keep || keep(m)))
        .map((m) => (m.block === undefined ? withDocMedia(m, undefined) : withDocMedia(m, fromDoc.media.get(m.block), fromDoc.typed.has(m.block)))),
      (channel.leftOut ?? []).filter((m) => shows(where, also, m))
    )
    if (!doc) return feed
    const posted = postedBlocks(channel.messages)
    return withLines(
      feed,
      fromDoc.lines.filter((l) => !posted.has(l.id)),
      where
    )
  }, [channel.messages, channel.leftOut, channel.code, where, also, doc, feeds, kept, since, keep])
  const olderHere = useMemo(
    () => since !== undefined && channel.messages.some((m) => m.seq > 0 && m.seq < since && shows(where, also, m) && inFeed(m, !!doc)),
    [channel.messages, since, where, also, doc]
  )
  const { talk: all, runs } = useMemo(() => splitUpdates(raw), [raw])
  const task = where.kind === "task" ? where.task : null
  const logged = jump && runs.some((r) => r.some((m) => m.seq === jump.m.seq)) ? jump.m.seq : null
  useLayoutEffect(() => showActivity(runs.length ? { runs, here: task, target: logged } : null), [runs, task, logged])
  useLayoutEffect(() => () => showActivity(null), [])
  const anyRow = raw.length > 0
  useEffect(() => {
    if (!anyRow) return
    const frame = requestAnimationFrame(() => markOnce("kiwi:first-message"))
    return () => cancelAnimationFrame(frame)
  }, [anyRow])
  const general = where.kind === "room" && where.room === "general"
  const compact = general ? channel.compact : undefined
  const proposal = general ? channel.proposal : undefined
  const through = compact?.through
  const [earlier, setEarlier] = useState(false)
  const unfolded = useMemo(() => (through === undefined || earlier ? all : all.filter((m) => m.seq < 0 || m.seq > through)), [all, through, earlier])
  const flat = use(FlatFeed)
  const chatter = useMemo(() => (where.kind === "room" && !flat ? chatterRuns(channel, unfolded) : new Map<number, ChatterRun>()), [channel, unfolded, where.kind, flat])
  const [shownChatter, setShownChatter] = useState<ReadonlySet<number>>(() => new Set())
  const toggleChatter = useCallback(
    (run: ChatterRun) =>
      setShownChatter((was) => {
        const seqs = new Set(run.run.map((m) => m.seq))
        return [...was].some((s) => seqs.has(s)) ? new Set([...was].filter((s) => !seqs.has(s))) : new Set([...was, run.first])
      }),
    []
  )
  const openTalk = useMemo(() => new Set([...new Set(chatter.values())].filter((r) => r.run.some((m) => shownChatter.has(m.seq))).map((r) => r.first)), [chatter, shownChatter])
  const jumpSeq = jump?.m.seq
  const talkOpen = useCallback((r: ChatterRun | undefined) => !r || openTalk.has(r.first) || (jumpSeq !== undefined && r.run.some((x) => x.seq === jumpSeq)), [openTalk, jumpSeq])
  const list = useMemo(() => unfolded.filter((m) => talkOpen(chatter.get(m.seq)) || chatter.get(m.seq)?.first === m.seq), [unfolded, chatter, talkOpen])
  const keys = useMemo(() => rowKeys(list), [list])
  const foldAt = through === undefined ? undefined : list.find((m) => m.seq > through)?.seq
  const proposalAt = proposal && list.some((m) => m.seq === proposal.seq) ? proposal.seq : undefined
  const [shownRuns, setShownRuns] = useState<ReadonlySet<number>>(() => new Set())
  const toggleRun = useCallback((first: number) => setShownRuns((was) => (was.has(first) ? new Set([...was].filter((s) => s !== first)) : new Set([...was, first]))), [])
  const bySeq = useMemo(() => new Map(channel.messages.map((m) => [m.seq, m])), [channel.messages])
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const working = workingIn(channel.people, where)
  const [fresh, setFresh] = useState(0)
  const [far, setFar] = useState(false)

  const [unread] = useState(() => {
    const fresh = list.filter(unreadIn(channel, where, also))
    const first = fresh[0]
    return first && first !== list[0] ? { seq: first.seq, count: fresh.length } : null
  })
  const mark = unread?.seq ?? null

  const [back] = useState(() => {
    const at = spot && !jump ? list.findIndex((m) => m.seq === spot.seq) : -1
    return spot && at >= 0 ? { offset: spot.offset, at } : null
  })
  const [span, setSpan] = useState<Span>(() =>
    back
      ? around(list, back.at)
      : mark === null
        ? { top: null, bottom: null }
        : around(
            list,
            list.findIndex((m) => m.seq === mark)
          )
  )
  const lastAt = span.bottom === null ? -1 : list.findIndex((m) => m.seq === span.bottom)
  const end = lastAt >= 0 ? lastAt + 1 : list.length
  const firstAt = span.top === null ? -1 : list.findIndex((m) => m.seq === span.top)
  const start = firstAt >= 0 && firstAt < end ? firstAt : Math.max(0, end - FIRST)
  const following = end === list.length
  const latest = useRef(false)
  const { scroller, content, spacer, stuck, live, remember, settle, toBottom, toOffset, toRow, unstick, lift, prepended } = useStick(following, !!doc)
  const [DocNow] = useState(() => docViewNow() ?? LiveThreadDoc)
  const revealed = useRef(false)
  useLayoutEffect(() => {
    const box = scroller.current
    const rows = content.current
    if (!box || !rows) return
    const unfinished = () => {
      const view = box.getBoundingClientRect()
      return [...rows.querySelectorAll(".md-plain, .lazy-wait")].some((el) => {
        const row = el.closest("[data-seq], section.blk")
        if (!row) return true
        const at = row.getBoundingClientRect()
        return at.bottom > view.top && at.top < view.bottom
      })
    }
    if (!unfinished()) {
      revealed.current = true
      return
    }
    rows.setAttribute("data-unfinished", "")
    const since = performance.now()
    let frame = 0
    const look = () => {
      if (unfinished() && performance.now() - since < WHOLE_MS) frame = requestAnimationFrame(look)
      else {
        revealed.current = true
        rows.removeAttribute("data-unfinished")
      }
    }
    frame = requestAnimationFrame(look)
    return () => {
      cancelAnimationFrame(frame)
      rows.removeAttribute("data-unfinished")
    }
  }, [scroller, content])
  useEffect(() => {
    void import("~/chat/markdown").then((m) => m.warmParser())
  }, [])
  const questions = channel.asks.some((a) => a.kind === "question")
  useEffect(() => {
    if (questions) void import("~/chat/question-card")
  }, [questions])
  const shownFrom = list[start]?.seq
  const shownTo = list[end - 1]?.seq
  const edges = useRef({ from: shownFrom, to: shownTo })
  const dropped = useRef<{ row: HTMLElement; top: number } | null>(null)
  useLayoutEffect(() => {
    const was = edges.current
    edges.current = { from: shownFrom, to: shownTo }
    if (shownFrom !== undefined && was.from !== undefined && shownFrom < was.from) prepended()
    const kept = dropped.current
    if (kept) {
      dropped.current = null
      if (kept.row.isConnected) lift(kept.top - kept.row.getBoundingClientRect().top)
      settle()
      return
    }
    const box = scroller.current
    const rows = content.current
    if (!box || !rows || following || end - start <= CAP) return
    if (shownFrom !== was.from || shownTo === undefined || was.to === undefined || shownTo <= was.to) return
    const cut = keepFrom(box, rows, list, start, end - CAP)
    if (!cut) return
    dropped.current = { row: cut.row, top: cut.row.getBoundingClientRect().top }
    lift(cut.tall)
    setSpan(spanOf(list, cut.from, end))
  }, [shownFrom, shownTo, following, start, end, list, settle, lift, prepended, scroller, content])
  const code = channel.code
  const holdEarlier = actions.holdEarlier
  const earlierPage = actions.earlier
  const holdFrom = list.length ? (list[Math.max(0, start - HOLD)]?.seq ?? null) : olderHere ? (since ?? null) : null
  useHold(code, "feed", holdFrom)
  const paging = useRef({ busy: false, done: false, dry: 0, length: -1 })
  const [paged, setPaged] = useState(0)
  useEffect(() => {
    const p = paging.current
    if (p.busy || p.done || start >= PREFETCH || (!list.length && !olderHere)) return
    p.dry = p.length === list.length ? p.dry + 1 : 0
    p.length = list.length
    if (!olderHere && p.dry >= DRY_PAGES) return
    p.busy = true
    void earlierPage(code).then((more) => {
      p.busy = false
      if (!more) p.done = true
      setPaged((n) => n + 1)
    })
  }, [code, start, list.length, olderHere, since, paged, earlierPage])
  const replying = useReplying()
  const quote = useCallback(
    (seq: number, excerpt: string) => {
      const m = list.find((x) => x.seq === seq)
      if (!m || also?.has(m)) return
      replying?.set(replyTo(m, excerpt))
    },
    [list, replying, also]
  )

  useEffect(() => {
    const near = [...list.slice(Math.max(0, start - MORE), start), ...list.slice(end, end + MORE)]
    const texts = near.flatMap((m) => (wordsRaw(m.text) && !m.system ? [{ text: wordsRaw(m.text), seq: m.seq, at: m.at }] : []))
    let stop = () => {}
    let live = true
    const timer = window.setTimeout(() => {
      void import("~/chat/markdown").then(({ warm }) => {
        if (live) stop = warm(texts, ({ text, seq, at }) => ({ markdown: linked(text, names, tasks, seq), at }))
      })
    }, 150)
    return () => {
      live = false
      window.clearTimeout(timer)
      stop()
    }
  }, [list, start, end, names, tasks])

  const opened = useRef(false)
  const pinned = useRef<Spot | null>(back && spot)
  useLayoutEffect(() => {
    if (opened.current) return
    opened.current = true
    const box = scroller.current
    const row = back && content.current ? rowAt(content.current, list, back.at) : null
    if (back && box && row) {
      toRow(row, back.offset)
      if (!stuck.current && unread) queueMicrotask(() => setFresh(unread.count))
      return
    }
    const line = content.current?.querySelector<HTMLElement>(".feed-new")
    if (!line || !unread) {
      if (!jump) holdEarlier(code, "to", null)
      return toBottom(false)
    }
    toOffset(line.offsetTop - 12)
    remember()
    if (!stuck.current) queueMicrotask(() => setFresh(unread.count))
  }, [back, list, unread, remember, toBottom, toOffset, toRow, stuck, content, scroller, jump, code, holdEarlier])

  const last = list.at(-1)
  const lastSeq = useRef(last?.seq ?? 0)
  const lines = useRef(docLines(list))
  useLayoutEffect(() => {
    const before = lastSeq.current
    const shown = lines.current
    lastSeq.current = last?.seq ?? 0
    lines.current = docLines(list)
    if (!last || last.seq === before) {
      if (doc) settle()
      return
    }
    const arriving = before ? arrivals(list, before, shown) : []
    if (arriving.length <= 3) {
      for (const m of arriving) {
        if (m.from === channel.you && !m.pending) continue
        land(content.current?.querySelector(`[data-seq="${m.seq}"]`), m.from === channel.you ? 16 : 8)
      }
    }
    if (last.from === channel.you && !live.current) {
      latest.current = true
      queueMicrotask(() => setSpan({ top: null, bottom: null }))
      return
    }
    if (last.from === channel.you && !doc) toBottom(false)
    else if (!stuck.current && !doc) setFresh((n) => n + list.filter((m) => m.seq > before && m.from !== channel.you && !m.system && !m.leftOut).length)
    settle()
    const box = scroller.current
    if (doc && box) {
      const bottom = box.getBoundingClientRect().bottom
      const below = arriving.filter(
        (m) => m.from !== channel.you && !m.system && !m.leftOut && (content.current?.querySelector(`[data-seq="${m.seq}"]`)?.getBoundingClientRect().top ?? bottom) >= bottom
      )
      if (below.length) setFresh((n) => n + below.length)
    }
  }, [last, list, channel.you, toBottom, settle, stuck, live, content, doc, scroller])

  const here = spotKey(channel.code, where)
  const movedAt = useRef(Number.NEGATIVE_INFINITY)
  const handAt = useRef(Number.NEGATIVE_INFINITY)
  const byHand = () => {
    handAt.current = performance.now()
  }
  const pointerAt = useRef(Number.NEGATIVE_INFINITY)
  const stillDue = useRef<number | undefined>(undefined)
  const underStill = (now: number) => {
    const box = scroller.current
    if (!box || now - pointerAt.current < STILL_MS) return
    if (!box.hasAttribute("data-scrolling")) box.setAttribute("data-scrolling", "")
    window.clearTimeout(stillDue.current)
    stillDue.current = window.setTimeout(() => box.removeAttribute("data-scrolling"), STILL_MS)
  }
  const pointerMoved = () => {
    pointerAt.current = performance.now()
    window.clearTimeout(stillDue.current)
    scroller.current?.removeAttribute("data-scrolling")
  }
  useEffect(() => () => window.clearTimeout(stillDue.current), [])
  const earlierDue = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(earlierDue.current), [])
  const onScroll = () => {
    remember()
    const box = scroller.current
    if (!box) return
    if (list.length && content.current) {
      const now = stuck.current ? null : spotIn(box, content.current)
      const pin = pinned.current
      if (!pin || !now || now.seq !== pin.seq || Math.abs(now.offset - pin.offset) > 2) {
        pinned.current = null
        keepSpot(here, now)
      }
    }
    if (stuck.current) setFresh(0)
    if (stuck.current && following) holdEarlier(code, "to", null)
    const below = box.scrollHeight - box.scrollTop - box.clientHeight
    setFar(!following || below > box.clientHeight * 1.5)
    const at = (i: number) => content.current?.querySelector(`[data-seq="${list[i]?.seq}"]`)?.getBoundingClientRect().top
    const top = box.getBoundingClientRect().top
    const cutBelow = (to: number) => to >= end || (at(to) ?? 0) - top > box.clientHeight * 2
    const cutAbove = (from: number) => from <= start || (at(from) ?? Infinity) - (content.current?.getBoundingClientRect().top ?? top) < below - box.clientHeight
    if (start > 0 && box.scrollTop < box.clientHeight * 3 && (!stuck.current || box.scrollHeight < box.clientHeight * 2)) {
      const wait = movedAt.current + QUIET_MS - performance.now()
      if (wait > 0) {
        window.clearTimeout(earlierDue.current)
        earlierDue.current = window.setTimeout(() => scrolled.current(), wait)
        return
      }
      const from = Math.max(0, start - MORE)
      const to = Math.min(end, from + CAP)
      const next = spanOf(list, from, cutBelow(to) ? to : end)
      startTransition(() => setSpan(next))
    } else if (!following && below < box.clientHeight * 3) {
      const to = Math.min(list.length, end + MORE)
      const from = Math.max(start, to - CAP)
      const next = spanOf(list, cutAbove(from) ? from : start, to)
      startTransition(() => setSpan(next))
    } else if (stuck.current && end - start > TAIL * 2) {
      const bottom = content.current?.getBoundingClientRect().bottom ?? 0
      const keeps = (from: number) => {
        const row = content.current ? rowAt(content.current, list, from) : null
        return !!row && bottom - row.getBoundingClientRect().top > box.clientHeight * 5
      }
      let cut = end - TAIL
      while (cut > start + MORE && !keeps(cut)) cut -= MORE
      if (cut > start + MORE) setSpan({ top: list[cut]?.seq ?? null, bottom: null })
    } else if (end - start > CAP) {
      if (cutAbove(end - CAP)) startTransition(() => setSpan(spanOf(list, end - CAP, end)))
      else if (cutBelow(start + CAP)) startTransition(() => setSpan(spanOf(list, start, start + CAP)))
    }
  }

  const scrolled = useRef(onScroll)
  useLayoutEffect(() => {
    scrolled.current = onScroll
  })
  const top = list[0]?.seq
  useEffect(() => {
    const box = scroller.current
    if (box && top !== undefined && !stuck.current && box.scrollTop < box.clientHeight * 3) scrolled.current()
  }, [top, scroller, stuck])
  useEffect(() => {
    const box = scroller.current
    if (box && start > 0 && stuck.current && box.scrollHeight < box.clientHeight * 2) scrolled.current()
  }, [start, scroller, stuck])

  const toggleEarlier = () => {
    if (earlier) return setEarlier(false)
    setEarlier(true)
    const at = through === undefined ? -1 : all.findIndex((m) => m.seq > through)
    if (at < 0) return
    unstick()
    setSpan(around(all, at))
  }

  const toLatest = () => {
    setFresh(0)
    setFar(false)
    if (following) {
      setSpan((s) => ({ ...s, bottom: null }))
      return toBottom(true)
    }
    latest.current = true
    setSpan({ top: null, bottom: null })
  }

  const known = useRef({ list, all })
  const wanted = useRef<number | null>(null)
  useLayoutEffect(() => {
    known.current = { list, all }
    if (latest.current && live.current) {
      latest.current = false
      toBottom(false)
    }
    const seq = wanted.current
    if (seq === null) return
    if (!all.some((m) => m.seq === seq)) {
      wanted.current = null
      return
    }
    settle()
    if (jumpTo(content.current, seq) || list.slice(start, end).some((m) => m.seq === seq)) wanted.current = null
  }, [list, all, start, end, following, live, toBottom, settle, content])
  const onQuote = useCallback(
    (seq: number, quoted = false) => {
      if (!quoted && specAsks.has(seq)) return openMessage(channel.code, seq)
      if (jumpTo(content.current, seq)) return
      const { list, all } = known.current
      const at = list.findIndex((m) => m.seq === seq)
      if (at >= 0) {
        wanted.current = seq
        setSpan(around(list, at))
        return
      }
      const folded = all.findIndex((m) => m.seq === seq)
      if (folded >= 0) {
        wanted.current = seq
        setEarlier(true)
        setSpan(around(all, folded))
        return
      }
      openMessage(channel.code, seq)
    },
    [content, channel.code, specAsks]
  )

  useEffect(() => {
    if (!jump || (jump.m.system && !jump.m.leftOut)) return
    const seq = jump.m.seq
    const { list, all } = known.current
    const folded = !list.some((m) => m.seq === seq)
    const pool = folded ? all : list
    const at = pool.findIndex((m) => m.seq === seq)
    if (at < 0) {
      onQuote(seq)
      return
    }
    unstick()
    if (folded) setEarlier(true)
    if (!content.current?.querySelector(`[data-seq="${seq}"]`)) setSpan(around(pool, at))
    let frame = 0
    let left = 30
    const land = () => {
      const row = content.current?.querySelector<HTMLElement>(`[data-seq="${seq}"]`)
      if (!row) {
        if (left-- > 0) frame = requestAnimationFrame(land)
        return
      }
      const first = paintHits(row.querySelector<HTMLElement>(".msg-text") ?? row, jump.terms)
      const target = first?.startContainer.parentElement ?? row
      target.scrollIntoView({ block: "center", behavior: "auto" })
      remember()
      flash(row)
    }
    frame = requestAnimationFrame(land)
    return () => {
      cancelAnimationFrame(frame)
      paintHits(null, [])
    }
  }, [jump, onQuote, content, unstick, remember])

  return (
    <FeedRevealed.Provider value={revealed}>
      <div className={doc ? "feed-wrap is-doc" : "feed-wrap"}>
        {where.kind !== "theirs" && (
          <Suspense fallback={null}>
            <QuotePick root={content} onQuote={quote} />
          </Suspense>
        )}
        <div
          className="feed"
          ref={scroller}
          onScroll={() => {
            const now = performance.now()
            if (now - handAt.current < HAND_MS) movedAt.current = now
            underStill(now)
            onScroll()
          }}
          onPointerMove={pointerMoved}
          onWheel={byHand}
          onPointerDown={byHand}
          onTouchStart={byHand}
          onKeyDown={byHand}
        >
          <KeepPlace box={scroller} />
          <div className="feed-list" ref={content}>
            {list.length === 0 && !compact
              ? channel.loading
                ? channel.connection === "live" && <Loading />
                : !olderHere && (
                    <Suspense fallback={null}>{Gap ? <Gap after="" from={0} to={null} empty={<Start channel={channel} where={where} />} /> : <Start channel={channel} where={where} />}</Suspense>
                  )
              : list.slice(start, end).map((m, k) => {
                  const i = start + k
                  const run = leftOutRun(list, i)
                  const open = !m.leftOut || shownRuns.has(runFirst(list, i))
                  const talk = chatter.get(m.seq)
                  const talkShown = talkOpen(talk)
                  const prev = list[i - 1]
                  const apart = !!also?.has(m)
                  const afterFold = !!prev && !talkOpen(chatter.get(prev.seq))
                  return (
                    <Fragment key={keys[i]}>
                      {Gap && (prev || !olderHere) && (
                        <Suspense fallback={null}>
                          <Gap after={prev?.from ?? ""} from={prev?.at ?? 0} to={m.at} />
                        </Suspense>
                      )}
                      {(i === 0 || !sameDay(list[i - 1]?.at ?? 0, m.at)) && (
                        <p className="day">
                          <span>{day(m.at)}</span>
                        </p>
                      )}
                      {m.membersOnly && !list[i - 1]?.membersOnly && where.kind === "dm" && (
                        <p className="day is-members" role="separator">
                          <span>{t("chat.conversation.members.only", { name: nickname(channel, where.with) })}</span>
                        </p>
                      )}
                      {m.seq === mark && (
                        <p className="feed-new" role="separator">
                          <span>{t("chat.conversation.new")}</span>
                        </p>
                      )}
                      {compact && m.seq === foldAt && (
                        <Suspense fallback={null}>
                          <HistoryFold channel={channel} compact={compact} earlier={earlier} onToggle={toggleEarlier} names={names} tasks={tasks} onQuote={onQuote} />
                        </Suspense>
                      )}
                      {run && <Fold run={run} open={open} onToggle={() => toggleRun(m.seq)} />}
                      {talk && talk.first === m.seq && <ChatterFold channel={channel} run={talk.run} open={talkShown} onToggle={() => toggleChatter(talk)} />}
                      {m.seq === proposalAt && proposal ? (
                        <Suspense fallback={null}>
                          <ProposalCard channel={channel} proposal={proposal} names={names} tasks={tasks} onQuote={onQuote} />
                        </Suspense>
                      ) : (
                        open &&
                        talkShown && (
                          <MessageRow
                            channel={channel}
                            m={m}
                            compact={m.seq !== mark && m.seq !== foldAt && !afterFold && compactAt(list, i)}
                            apart={apart}
                            names={names}
                            tasks={tasks}
                            quote={quoteOf(list, i, bySeq)}
                            onQuote={onQuote}
                            replyNext={replyNextAt(list, i)}
                          />
                        )
                      )}
                    </Fragment>
                  )
                })}
            {Gap && last && following && (
              <Suspense fallback={null}>
                <Gap after={last.from} from={last.at} to={null} />
              </Suspense>
            )}
            {compact && foldAt === undefined && (
              <Suspense fallback={null}>
                <HistoryFold channel={channel} compact={compact} earlier={earlier} onToggle={toggleEarlier} names={names} tasks={tasks} onQuote={onQuote} />
              </Suspense>
            )}
            {proposal && proposalAt === undefined && end === list.length && (
              <Suspense fallback={null}>
                <ProposalCard channel={channel} proposal={proposal} names={names} tasks={tasks} onQuote={onQuote} />
              </Suspense>
            )}
            {doc && following && !channel.loading && (
              <Suspense fallback={<Wait />}>
                <DocNow channel={channel} where={where} thread={doc} />
              </Suspense>
            )}
            {!quiet && working.length > 0 && !channel.loading && <Working people={working} />}
          </div>
          <div className="feed-room" ref={spacer} aria-hidden="true" />
        </div>
        {(fresh > 0 || far) && (
          <button type="button" className="feed-jump" onClick={toLatest}>
            {fresh > 0 ? t("chat.conversation.new.messages", { count: fresh }) : t("chat.conversation.jump.latest")}
            <span aria-hidden="true"> ↓</span>
          </button>
        )}
      </div>
    </FeedRevealed.Provider>
  )
}

function ChatterFold({ channel, run, open, onToggle }: { channel: Channel; run: readonly Message[]; open: boolean; onToggle: () => void }) {
  return (
    <p className="sys" data-seq={run[0]?.seq}>
      <span className="sys-line" />
      <span className="sys-text">{chatterLine(run, (n) => nickname(channel, n))}</span>
      <button type="button" className="fold-act" aria-expanded={open} onClick={onToggle}>
        {open ? t("chat.conversation.hide") : t("chat.conversation.show")}
      </button>
    </p>
  )
}

function Fold({ run, open, onToggle }: { run: readonly Message[]; open: boolean; onToggle: () => void }) {
  return (
    <p className="fold" data-seq={run[0]?.seq}>
      <span className="sys-line" />
      <span>{foldText(run)}</span>
      <button type="button" className="fold-act" aria-expanded={open} onClick={onToggle}>
        {open ? t("chat.conversation.hide") : run.length === 1 ? t("chat.conversation.show.it") : t("chat.conversation.show.them")}
      </button>
    </p>
  )
}

export function ReadOnly({ channel, between: names }: { channel: Channel; between: readonly [string, string] }) {
  return (
    <div className="compose">
      <p className="compose-note">{t("chat.conversation.only.write", { names: between(channel, names) })}</p>
    </div>
  )
}

function Working({ people }: { people: Person[] }) {
  const go = useGo()
  const open = useChannelHere()
  const named = people.slice(0, 3)
  const more = people.length - named.length
  return (
    <p className="working" data-aside="" aria-live="polite">
      <span className="working-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="working-text">
        {named.map((p, i) => (
          <Fragment key={p.name}>
            {i > 0 && ", "}
            <button type="button" className="working-name" onClick={() => go(open ? personGo(open, p.name) : { to: "modal", modal: { kind: "person", name: p.name } })}>
              {shown(p)}
            </button>{" "}
            {liveOf(p)?.text}
          </Fragment>
        ))}
        {more > 0 && t("chat.conversation.more.working", { count: more })}
      </span>
    </p>
  )
}
