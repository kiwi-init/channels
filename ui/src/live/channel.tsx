import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, QUIET_MINUTES, reviewCheckOf, type Message as Wire } from "@kiwi/core/protocol.ts"
import { reviewStillRequired } from "@kiwi/core/prs.ts"
import { dmPlace, fullyTrusted, placeKey, type ChannelState } from "@kiwi/core/state.ts"
import { channelTitle, loadRecent, saveRecent } from "@kiwi/channel/recent.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { useKnownChannels } from "@kiwi/channel/list.ts"
import { type StoredMember } from "@kiwi/channel/store.ts"
import { useIcons } from "@kiwi/app/icons.ts"
import { markSeen, setOpenNews } from "@kiwi/channel/news.ts"
import { lastPreview } from "@kiwi/app/preview.ts"
import { sendsInTurn } from "@kiwi/app/send-order.ts"
import { markSeenIn, roomsFrom, seenIn, sendFrom, useSeen } from "@kiwi/app/threads.ts"
import { useNewMembers, useNewPowers } from "~/live/defaults"
import { kept, useKept } from "~/live/keep"
import { withReach } from "~/live/reach"
import { capUnsent, changeUnsent, landedOut, newSendId, nextUnsentKey, ownMedia, pendingOf, retryIn, settleGone, takeBack, unsentToDraft } from "~/live/unsent"
import { useResend, useUnsent } from "~/live/use-unsent"
import { asksOf, directsOf, groupsOf, issuesOf, leftOutOf, messagesOf, formerOf, rowCache, nextOf, peopleOf, prsOf, roomsOf, taskMentionsOf, theirsOf, type Pending } from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useBoard, useStable } from "~/live/board"
import { TASK_TICK_MS } from "~/tasks/tick"
import { iconUrl } from "~/live/icon"
import { usePinsHere } from "~/live/pins"
import { usePublishFace } from "~/live/face"
import { usePictures } from "~/live/pictures"
import { isMuted } from "~/live/mute"
import { noteOwned } from "~/live/owned"
import { usePrefs } from "~/live/prefs"
import { busyOf, reachedOf, receiptsOf, withReceipts } from "~/live/receipts"
import { checkpointRoundOf } from "~/live/checkpoints"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { arrivals } from "~/live/persona-later"
import { firstMarks, lastIn, seenByThread, seenKeyOf } from "~/live/seen-place"
import { followsIn, threadSeenKey, threadsOf } from "~/live/threads"
import { closeOpened, markGone, publish, type Run } from "~/live/store"
import { useWakes } from "~/live/wakes"
import { useSharedHere } from "~/live/shared"
import { appCan } from "~/live/app-can"
import { useMarksSync } from "~/live/read-sync"
import { dailyLimit, refusal } from "~/live/refused"
import { myUsage } from "~/live/usage"
import { loadUsage, showLimit } from "~/usage/store"
import { backWords, composerKey, giveBack } from "~/chat/drafts"
import { giveBackBlock, onDocChange, takeOutBlock } from "~/chat/doc/give-back"
import { stashText } from "~/chat/stash"
import { dmInRoom, dmRoomOf, dmsOnce } from "~/live/dm"
import { freeOf, specAsksOf, specsOf } from "~/live/specs"
import { clock, useNow } from "~/kit/time"
import type { Channel, DmWay, SendExtras, Where } from "~/model"
import { nicknamesOf } from "~/names"
import { openAsks } from "~/needs/open"

export interface View {
  where: Where | null
  task: number | null
  thread: number | null
}

const PENDING_MAX = 50

const LEADING = /^(?:\s*@([\p{L}\p{N}_.-]+)[\s,]*)+/u

function named(body: string, names: ReadonlySet<string>): string[] {
  const lead = LEADING.exec(body)?.[0] ?? ""
  return [...lead.matchAll(/@([\p{L}\p{N}_.-]+)/gu)].flatMap((m) => (m[1] && names.has(m[1]) ? [m[1]] : []))
}

function sendOptions(state: ChannelState, messages: readonly Wire[], me: string, where: Exclude<Where, { kind: "theirs" }>, body: string, opts: Omit<SendExtras, "images">): SendOptions {
  const names = new Set([...state.members.values()].filter((m) => m.active && m.name !== me).map((m) => m.name))
  const re = opts.replyTo ?? opts.inThread
  const target = opts.replyTo !== undefined ? messages.find((m) => m.seq === opts.replyTo) : undefined
  const mentioned = named(body, names)
  const to = mentioned.length ? mentioned : target && target.from !== me ? [target.from] : undefined
  const base: SendOptions = {
    kind: "msg",
    ...(re !== undefined ? { re: [re] } : {}),
    ...(re !== undefined && opts.side ? { side: true } : {}),
    ...(to ? { to } : {}),
    ...(opts.block ? { block: opts.block } : {}),
    ...ownMedia(opts.media),
    ...(opts.id ? { id: opts.id, cid: opts.id } : {}),
  }
  if (where.kind === "dm") return { ...base, ...sendFrom(state, dmPlace(me, where.with), me) }
  if (where.kind === "task") return { ...base, ...sendFrom(state, { kind: "task", task: where.task }, me) }
  return where.room === GENERAL_ROOM ? base : { ...base, room: where.room }
}

interface Sending extends Pick<Run, "ch" | "me" | "messages" | "roster" | "send" | "state"> {
  people: Channel["people"]
  settled: boolean
  dmOnce: ReturnType<typeof dmsOnce>
}

type Who = Pick<Sending, "me" | "people" | "roster" | "settled" | "state">

const seatOf = ({ people, roster }: Pick<Who, "people" | "roster">, other: string) => (dmInRoom({ people }, other) ? roster.find((r) => r.active && r.name === other) : undefined)

const knownWay = ({ me, state }: Pick<Who, "me" | "state">, other: string): DmWay | undefined => {
  const room = dmRoomOf(state, me, other)
  if (room !== undefined) return { kind: "room", room }
  return state.members.get(other)?.kind === "agent" ? { kind: "open" } : undefined
}

export function dmNow(from: Who, where: Where): DmWay | undefined {
  if (where.kind !== "dm") return undefined
  const known = knownWay(from, where.with)
  const seat = from.settled ? seatOf(from, where.with) : undefined
  return known ?? (seat && !seat.xpk ? { kind: "open" } : undefined)
}

async function dmWayFor(from: Sending, other: string, marked: DmWay | undefined): Promise<DmWay> {
  if (marked?.kind === "room") return marked
  const known = knownWay(from, other)
  if (known) return known
  const { ch, dmOnce, settled } = from
  const waits = () => new Error(t("live.channel.dm.waits", { name: other }))
  const seat = seatOf(from, other)
  if (!seat && settled) throw new Error(t("live.channel.dm.left", { name: other }))
  if (seat && marked) return marked
  const { name, pk, xpk } = seat ?? {}
  if (!name || !pk || !xpk) throw waits()
  const room = await dmOnce(other, async () => {
    if (!(await appCan("makeDm"))) return undefined
    try {
      return await ch.makeDm({ name, pk, xpk })
    } catch (err) {
      if (/no such call|not a call|unknown call/i.test(err instanceof Error ? err.message : String(err))) return undefined
      throw waits()
    }
  })
  if (room === undefined) throw new Error(t("live.channel.dm.update", { name: other }))
  return { kind: "room", room }
}

async function intoDm<T>(state: ChannelState, room: string, send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (err) {
    const why = refusal(err)
    if (why === null || (state.rooms.has(room) && !/doesn't know a room/.test(why))) throw err
    throw new Error(why, { cause: err })
  }
}

function sendWhole({ me, messages, send, state }: Sending, where: Exclude<Where, { kind: "theirs" }>, body: string, id: string, opts: SendExtras): Promise<number> {
  const re = opts.replyTo ?? opts.inThread
  const imgs = opts.images?.length ? { imgs: opts.images } : {}
  if (opts.dm?.kind !== "room") return send(body, { ...sendOptions(state, messages, me, where, body, { ...opts, id }), ...imgs })
  const { room } = opts.dm
  return intoDm(state, room, () =>
    send(body, {
      kind: "msg",
      room,
      id,
      cid: id,
      ...(re !== undefined ? { re: [re] } : {}),
      ...(re !== undefined && opts.side ? { side: true } : {}),
      ...(opts.block ? { block: opts.block } : {}),
      ...ownMedia(opts.media),
      ...imgs,
    })
  )
}

interface Posting extends Sending, Pick<Run, "code" | "roomId"> {
  inTurn: ReturnType<typeof sendsInTurn>
  refused: (words: string, inPlace: boolean) => void
  failed: (why: string, err: unknown) => void
}

export async function postLine(from: Posting, where: Where, text: string, extras: SendExtras): Promise<number> {
  if (where.kind === "theirs") throw new Error(t("live.channel.theirs"))
  const { code, messages, roomId, state } = from
  const body = text.trim()
  const typed = !extras.id && !extras.block && !extras.retry
  const dm = typed ? dmNow(from, where) : extras.dm
  const opts = dm ? { ...extras, dm } : extras
  const key = nextUnsentKey()
  const id = opts.id ?? newSendId()
  const landed = new Set(messages.map((m) => m.seq))
  const change = (by: (list: Pending[]) => Pending[]) => void changeUnsent(roomId, by)
  let found = opts.dm
  const next = pendingOf(key, where, body, id, opts)
  change((list) => capUnsent([...list.filter((p) => p.seq === undefined || !landed.has(p.seq)), next], PENDING_MAX))
  try {
    const seq = await from.inTurn(async () => {
      const re = opts.replyTo ?? opts.inThread
      const { staysIn } = re !== undefined && re > 0 ? await import("~/live/where-is") : {}
      const stays = async () => (re === undefined ? undefined : staysIn?.(from, re, where))
      await (opts.dm?.kind === "room" ? intoDm(state, opts.dm.room, stays) : stays())
      if (where.kind !== "dm") return sendWhole(from, where, body, id, opts)
      const way = await dmWayFor(from, where.with, opts.dm)
      found = way
      opts.onWay?.(way)
      change((list) => list.map((p) => (p.key === key ? { ...p, dm: way } : p)))
      return sendWhole(from, where, body, id, { ...opts, dm: way })
    })
    change((list) => list.map((p) => (p.key === key ? { ...p, seq } : p)))
    return seq
  } catch (err) {
    const why = refusal(err)
    if (why === null) {
      const failed = err instanceof Error ? err.message : String(err)
      change((list) => list.map((p) => (p.key === key ? { ...p, failed } : p)))
      from.failed(failed, err)
      throw err
    }
    change((list) => list.filter((p) => p.key !== key))
    if (opts.block && opts.docLine) takeBack(roomId, { ...next, ...(found ? { dm: found } : {}) }, opts.block.id, why, giveBackBlock)
    const images = opts.images ?? []
    const inPlace = !!opts.block || !!opts.keptInBox
    from.refused(inPlace ? why : backWords(why, giveBack(composerKey(code, where, opts.inThread), body, images, stashText), images.length), inPlace)
    throw err
  }
}

function useShown(): boolean {
  return useSyncExternalStore(
    (l) => {
      document.addEventListener("visibilitychange", l)
      return () => document.removeEventListener("visibilitychange", l)
    },
    () => !document.hidden
  )
}

const nameOf = (item: { name: string }): string => item.name
const idOf = (item: { id: string }): string => item.id

export const OpenMember = memo(function OpenMember({ member, view }: { member: StoredMember; view: View }) {
  const live = useChannel(member)
  const {
    ch,
    state,
    messages: shownWire,
    reach,
    roster,
    rosterIn,
    online,
    asleep,
    answered,
    requests,
    isOwner,
    connection,
    gone,
    ready,
    caughtUp,
    send,
    refreshRequests,
    refreshRoster,
    foldFrom,
    marks,
    pkOf,
    github,
    older,
    docLines,
    keepDocLines,
  } = live
  const messages = useMemo(() => withReach(reach, shownWire, state.openAsks), [reach, shownWire, state.openAsks])
  const since = shownWire[0]?.seq
  const me = member.identity.name
  const roomId = member.access.roomId
  const code = member.code
  const seen = useSeen(roomId)
  const wakes = useWakes(roomId)
  const elsewhere = useSharedHere(roomId)
  const newMembers = useNewMembers(roomId)
  const newPowers = useNewPowers(roomId)
  const pictures = usePictures(code, ch, shownWire)
  useMarksSync(ch, roomId, caughtUp)
  const known = useKnownChannels()
  const icon = iconUrl(useIcons().get(roomId) ?? null)
  const pending = useUnsent(roomId)
  const [inTurn] = useState(sendsInTurn)
  const [dmOnce] = useState(dmsOnce)
  const shown = useShown()

  usePublishFace(state, me, connection === "live", send)
  const people = useKept(
    useMemo(
      () => peopleOf(state, roster, online, me, wakes, asleep).map((p) => (elsewhere.has(p.name) ? { ...p, sharesElsewhere: elsewhere.get(p.name) ?? [] } : p)),
      [state, roster, online, me, wakes, asleep, elsewhere]
    ),
    nameOf
  )
  const former = useKept(
    useMemo(() => formerOf(state, me), [state, me]),
    nameOf
  )
  const nicknameKey = [...state.members.values()].map((m) => `${m.name}\u0000${m.display ?? ""}`).join("\n")
  const nicknames = useMemo(() => nicknamesOf(nicknameKey ? nicknameKey.split("\n").map((line) => ({ name: line.split("\u0000")[0] ?? "", display: line.split("\u0000")[1] })) : []), [nicknameKey])
  const pins = usePinsHere(requests)
  const asks = useMemo(() => asksOf(state, messages, me, isOwner, requests, roster, pins), [state, messages, me, isOwner, requests, roster, pins])
  const mine = useMemo(() => new Set(pending.some((p) => p.failed !== undefined && p.id) ? messages.flatMap((m) => (m.from === me ? [m.id] : [])) : []), [pending, messages, me])
  const unsent = useMemo(() => landedOut(pending, mine).filter((p) => !p.gone), [pending, mine])
  const [cache] = useState(rowCache)
  const rows = useMemo(() => messagesOf(state, messages, me, asks.askOf, pictures, unsent, cache), [state, messages, me, asks.askOf, pictures, unsent, cache])
  const busy = useMemo(() => busyOf(people), [people])
  const reached = useMemo(() => reachedOf(online, asleep, answered), [online, asleep, answered])
  const receipts = useMemo(() => receiptsOf(state, shownWire, me, marks, pkOf, clock, busy, undefined, reached), [state, shownWire, me, marks, pkOf, busy, reached])
  const mapped = useMemo(() => kept(code, withReceipts(rows, receipts)), [code, rows, receipts])
  const leftOut = useKept(useMemo(() => (isOwner ? leftOutOf(state, shownWire, me) : []), [isOwner, state, shownWire, me]))
  const listed = useTasksNow(state, asks.held, me, messages)
  const board = useBoard(state)
  const tick = useNow(TASK_TICK_MS)
  const taskGroups = useMemo(() => groupsOf(board, me, tick), [board, me, tick])
  const specs = useMemo(() => specsOf(board, me), [board, me])
  const free = useMemo(() => freeOf(board), [board])
  const everyAsk = useKept(
    useMemo(() => [...asks.asks, ...specAsksOf(specs)], [asks.asks, specs]),
    idOf
  )
  const settled = useKept(asks.settled, idOf)
  const from = roomsFrom(roomId)
  const { muted } = usePrefs()
  const rooms = useKept(
    useMemo(() => roomsOf(state, messages, me, seen, from).map((r) => (isMuted(muted, code, r.id) ? { ...r, muted: true as const } : r)), [state, messages, me, seen, from, muted, code]),
    idOf
  )
  const directs = useKept(useMemo(() => directsOf(state, messages, me, seen), [state, messages, me, seen]))
  const taskMentions = useStable(useMemo(() => taskMentionsOf(state, messages, me, seen, from), [state, messages, me, seen, from]))
  const tasks = useMemo(
    () =>
      listed.map((task) => {
        const mentions = taskMentions.get(task.id)
        return mentions ? { ...task, mentions } : task
      }),
    [listed, taskMentions]
  )
  const threads = useKept(useMemo(() => threadsOf(state, messages, me, seen, from), [state, messages, me, seen, from]))
  const follows = useMemo(() => followsIn(seen), [seen])
  const theirs = useKept(useMemo(() => theirsOf(state, messages, me), [state, messages, me]))
  const others = useMemo(() => people.filter((p) => !p.you), [people])
  const title = channelTitle(
    { name: known.find((c) => c.code === code)?.name ?? member.name },
    others.length ? { from: "", text: "", ts: 0, people: others.map((p) => p.display ?? p.name) } : loadRecent(code)
  )

  const facts = useMemo(() => [...state.facts.values()].sort((a, b) => a.key.localeCompare(b.key)).map((f) => ({ key: f.key, value: f.value, by: f.by, at: f.ts })), [state.facts])
  const next = nextOf(state)
  const prs = useMemo(() => prsOf(board), [board])
  const issues = useMemo(() => issuesOf(board), [board])
  const reviewCheck = reviewCheckOf(roomId)
  const required = useStable(useMemo(() => reviewStillRequired(state, reviewCheck), [state, reviewCheck]))
  const stillRequired = useMemo(() => ({ repos: required, check: reviewCheck }), [required, reviewCheck])
  const repos = useMemo(() => [...state.repos], [state.repos])
  const hold = useMemo(() => (state.hold ? { ...(state.hold.note ? { note: state.hold.note } : {}), by: state.hold.by, at: state.hold.at } : undefined), [state.hold])
  const docs = useMemo(() => Object.fromEntries(state.docs), [state.docs])
  const mergedAt = useMemo(() => [...state.github.prs.values()].flatMap((p) => (p.state === "merged" ? [p.at] : [])), [state.github.prs])

  const checkpoints = useStable(useMemo(() => checkpointRoundOf(state), [state]))
  const trusted = !isOwner && fullyTrusted(state.members.get(me))
  const channel = useMemo(
    (): Channel => ({
      code,
      title,
      ...(Object.keys(docLines).length ? { docLines } : {}),
      ...(icon ? { icon } : {}),
      youOwn: isOwner,
      ...(!isOwner && people.some((p) => p.you && p.managesAgents) ? { youManageAgents: true } : {}),
      ...(trusted ? { youTrusted: true } : {}),
      you: me,
      ...(state.lead ? { lead: state.lead } : {}),
      ...(state.charter ? { goal: state.charter.text } : {}),
      ...(facts.length ? { facts } : {}),
      ...(next ? { next } : {}),
      mergedAt,
      ...(hold ? { hold } : {}),
      ...(state.compact ? { compact: state.compact } : {}),
      ...(state.compactProposal ? { proposal: state.compactProposal } : {}),
      newMembers,
      newPowers,
      repos,
      prs,
      issues,
      ...(github ? { github } : {}),
      ...(state.githubWrite !== null ? { githubWrite: true } : {}),
      ...(state.branchPrefix ? { branchPrefix: state.branchPrefix } : {}),
      ...(state.quietMs !== QUIET_MINUTES * 60_000 ? { quietMinutes: state.quietMs / 60_000 } : {}),
      ...(state.reviewReset ? { reviewReset: true as const } : {}),
      ...(state.tapToAnswer ? { tapToAnswer: true as const } : {}),
      ...(state.checkpointDaily ? { checkpointDaily: state.checkpointDaily } : {}),
      ...(checkpoints ? { checkpoints } : {}),
      ...(state.landing && state.landing !== "none" ? { landing: state.landing } : {}),
      ...(required.length ? { reviewStillRequired: stillRequired } : {}),
      rooms,
      directs,
      threads,
      follows,
      theirs,
      people,
      former,
      nicknames,
      messages: mapped,
      ...(since !== undefined && since !== messages[0]?.seq ? { since } : {}),
      ...(leftOut.length ? { leftOut } : {}),
      tasks,
      taskGroups,
      ...(specs.length ? { specs } : {}),
      ...(state.specsOnly !== null ? { specsOnly: true as const } : {}),
      free,
      asks: everyAsk,
      ...(settled.length ? { settled } : {}),
      connection,
      docs,
      ...(ready ? {} : { loading: true }),
      ...(ready && !caughtUp ? { behind: true as const } : {}),
    }),
    [
      code,
      title,
      docLines,
      icon,
      isOwner,
      me,
      state.lead,
      state.charter,
      facts,
      next,
      mergedAt,
      hold,
      state.compact,
      state.compactProposal,
      newMembers,
      newPowers,
      repos,
      prs,
      issues,
      github,
      state.githubWrite,
      state.branchPrefix,
      state.quietMs,
      state.reviewReset,
      state.tapToAnswer,
      state.checkpointDaily,
      checkpoints,
      state.landing,
      required,
      stillRequired,
      rooms,
      directs,
      threads,
      follows,
      theirs,
      people,
      former,
      nicknames,
      mapped,
      since,
      messages,
      leftOut,
      tasks,
      taskGroups,
      specs,
      state.specsOnly,
      free,
      everyAsk,
      settled,
      connection,
      docs,
      ready,
      caughtUp,
      trusted,
    ]
  )

  const loaded = ready && rosterIn && caughtUp
  const post = useCallback(
    (where: Where, text: string, extras: SendExtras): Promise<number> =>
      postLine(
        {
          ch,
          code,
          dmOnce,
          inTurn,
          me,
          messages,
          people: channel.people,
          roomId,
          roster,
          send,
          settled: loaded,
          state,
          refused: (words, inPlace) => announce(inPlace ? t("live.channel.not.sent", { why: words }) : words, "error"),
          failed: (_, err) => {
            if (!dailyLimit(err)) return
            loadUsage(myUsage, true)
            showLimit(code)
          },
        },
        where,
        text,
        extras
      ),
    [state, messages, me, send, inTurn, dmOnce, channel, roster, ch, code, roomId, loaded]
  )
  const dmHere = useCallback((where: Where) => dmNow({ me, people: channel.people, roster, settled: loaded, state }, where), [me, channel.people, roster, loaded, state])

  const toDraft = useCallback((key: number) => unsentToDraft(roomId, key, giveBackBlock, takeOutBlock), [roomId])
  const retry = useCallback((key: number): Promise<number> => retryIn(roomId, key, post, giveBackBlock), [roomId, post])
  useEffect(() => {
    const settle = () => settleGone(roomId, takeOutBlock)
    settle()
    return onDocChange(settle)
  }, [roomId])
  useResend(roomId, connection === "live", retry, mine)

  const run = useMemo(
    (): Run => ({
      code,
      roomId,
      me,
      isOwner,
      ch,
      state,
      messages,
      roster,
      requests,
      send,
      post,
      dmNow: dmHere,
      retry,
      discard: toDraft,
      refreshRequests,
      refreshRoster,
      foldFrom,
      older,
      keepDocLines,
    }),
    [code, roomId, me, isOwner, ch, state, messages, roster, requests, send, post, dmHere, retry, toDraft, refreshRequests, refreshRoster, foldFrom, older, keepDocLines]
  )

  useLayoutEffect(() => {
    if (!gone) return publish({ code, channel, run })
    markGone({ code, title, why: gone })
    closeOpened(code)
  }, [code, channel, run, gone, title])
  useLayoutEffect(() => () => closeOpened(code), [code])

  useEffect(() => {
    if (ready) noteOwned(code, isOwner)
  }, [ready, code, isOwner])

  useEffect(() => {
    if (!isOwner || !ready || connection !== "live" || state.specsOnly !== null) return
    void import("~/live/manage")
      .then((m) => (m.takeFresh(code) ? Promise.all([m.setSpecsOnly(code, true), m.setTapToAnswer(code, true)]) : undefined))
      .catch(() => {
        // The switch stays off; the owner turns it on in the channel's settings.
      })
  }, [isOwner, ready, connection, state.specsOnly, code])

  const firstVisit = useRef(Object.keys(seenIn(roomId)).length === 0)
  useEffect(() => {
    if (!firstVisit.current || !messages.length) return
    firstVisit.current = false
    markSeenIn(roomId, firstMarks(state, messages, me))
  }, [firstVisit, messages, state, roomId, me])

  useEffect(() => {
    for (const { name, persona } of arrivals(code, people))
      void import("~/live/manage")
        .then((m) => m.setPersona(code, name, persona))
        .catch((e: unknown) => announce(t("live.channel.persona.not.set", { name, why: e instanceof Error ? e.message : String(e) }), "error"))
  }, [code, people])

  const where = view.where
  const lastHere = useMemo(() => (where ? lastIn(messages, state, me, where) : 0), [messages, state, me, where])
  useEffect(() => {
    if (!where || !lastHere || !shown) return
    markSeenIn(roomId, { [seenKeyOf(state, where, me)]: lastHere })
  }, [where, lastHere, roomId, me, shown, state])
  const openThread = view.thread
  const lastInThread = useMemo(() => (openThread === null ? 0 : (threads.find((t) => t.root === openThread)?.lastSeq ?? 0)), [openThread, threads])
  useEffect(() => {
    if (openThread === null || !lastInThread || !shown) return
    markSeenIn(roomId, { ...seenByThread(messages, state, me, openThread, seenIn(roomId)), [threadSeenKey(openThread)]: lastInThread })
  }, [openThread, lastInThread, roomId, shown, messages, state, me])
  const task = view.task
  const lastInTask = useMemo(() => (task === null ? 0 : (state.places.get(placeKey({ kind: "task", task }))?.last ?? 0)), [task, state.places])
  useEffect(() => {
    if (task !== null && lastInTask && shown) markSeenIn(roomId, { [placeKey({ kind: "task", task })]: lastInTask })
  }, [task, lastInTask, roomId, shown])

  const needs = useMemo(() => openAsks(asks).length, [asks])
  const top = Math.max(live.head, messages.at(-1)?.seq ?? 0)
  const unreadHere = rooms.reduce((n, r) => n + (r.muted ? r.mentions : r.unread), 0) + directs.reduce((n, d) => n + d.unread, 0)
  useEffect(() => {
    if (top > 0 && shown) markSeen(roomId, top, needs)
  }, [roomId, top, needs, shown])
  const mentionsHere = rooms.reduce((n, r) => n + r.mentions, 0) + directs.reduce((n, d) => n + d.unread, 0) + [...taskMentions.values()].reduce((n, k) => n + k, 0)
  useEffect(() => setOpenNews({ room: roomId, unread: unreadHere, needs, mentions: mentionsHere }), [roomId, unreadHere, needs, mentionsHere])
  useEffect(() => () => setOpenNews(null), [roomId])

  useEffect(() => {
    const last = lastPreview(messages, (seq) => state.trust.get(seq))
    const prior = loadRecent(code)
    if (!last && !others.length) return
    const lead = last ? state.lead : prior?.lead
    saveRecent(code, {
      from: last ? (last.from === me ? t("live.channel.recent.you") : last.from) : (prior?.from ?? ""),
      text: last ? last.body.slice(0, 120) : (prior?.text ?? ""),
      ts: last?.ts ?? prior?.ts ?? member.at,
      people: others.length ? others.map((p) => p.display ?? p.name) : (prior?.people ?? []),
      ...(lead ? { lead } : {}),
    })
  }, [messages, others, state, code, me, member.at])

  return null
})
