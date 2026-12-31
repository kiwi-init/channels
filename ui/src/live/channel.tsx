import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import type { SendOptions } from "@kiwi/core/client.ts"
import { GENERAL_ROOM, QUIET_MINUTES, reviewCheckOf, type Message as Wire } from "@kiwi/core/protocol.ts"
import { turnsOf } from "@kiwi/core/turns.ts"
import { reviewStillRequired } from "@kiwi/core/prs.ts"
import { docTakesRoom, docThread } from "@kiwi/core/doc/threads.ts"
import { surelyIn } from "@kiwi/core/state/places.ts"
import { dmPlace, fullyTrusted, placeKey, wireRoom, type ChannelState } from "@kiwi/core/state.ts"
import { readerOf } from "@kiwi/channel/reader.ts"
import { channelTitle, loadRecent, saveRecent } from "@kiwi/channel/recent.ts"
import { useChannel } from "@kiwi/channel/use-channel.ts"
import { useKnownChannels } from "@kiwi/channel/list.ts"
import { keptWhenLost, type StoredMember } from "@kiwi/channel/store.ts"
import { useIcons } from "@kiwi/app/icons.ts"
import { lastPreview } from "@kiwi/app/preview.ts"
import { sendsInTurn } from "@kiwi/app/send-order.ts"
import { markSeenIn, roomsFrom, seenIn, sendFrom, useSeen } from "@kiwi/app/threads.ts"
import { settleUnopened } from "@kiwi/channel/unopened.ts"
import { useNewMembers, useNewPowers } from "~/live/defaults"
import { kept, useKept } from "~/live/keep"
import { apartFrom, writtenAside } from "~/live/aside"
import { readTogether, splitAsides, useAsidesFrom, useShownHere, useTogetherAt } from "~/live/asides-from"
import { usePendingStart } from "~/live/lead-start"
import { startsLate, withReach } from "~/live/reach"
import {
  capUnsent,
  changeUnsent,
  landedOut,
  lateFrom,
  newSendId,
  nextResend,
  nextUnsentKey,
  openUnsent,
  owedAgain,
  ownMedia,
  Pace,
  resendDue,
  resendOf,
  stoppedBy,
  retryUnsent,
  returnUnsent,
  rowOf,
  tooLate,
  typedAgain,
  unsentIn,
  watchUnsent,
  withoutLost,
  withRow,
} from "~/live/unsent"
import { hasLeft } from "~/live/unsent-exit"
import { ownerOf } from "~/live/unsent-shelf"
import { keptOrBoxed, overRelay, sendRow, staysInBox, type DmFrom } from "~/live/over-relay"
import {
  asksOf,
  directsOf,
  groupsOf,
  issuesOf,
  leftOutOf,
  messagesOf,
  factsOf,
  formerOf,
  namesIn,
  rowCache,
  nextOf,
  peopleOf,
  prsOf,
  asideReadIn,
  roomsOf,
  taskMentionsOf,
  theirsOf,
  type Pending,
} from "~/live/map"
import { useTasksNow } from "~/live/tasks-now"
import { useBoard, useStable } from "~/live/board"
import { TASK_TICK_MS } from "~/tasks/tick"
import { iconUrl } from "~/live/icon"
import { usePinsHere } from "~/live/pins"
import { usePublishFace } from "~/live/face"
import { landedAt, Landing, sendReply, type LiveView } from "~/live/landing"
import { aimed, localSeq, reachableHere, takesDirect, turnImages, useLeadLine, withTurns } from "~/live/lead-turns"
import { useStarting } from "~/live/starting"
import { usePictures } from "~/live/pictures"
import { isMuted } from "~/live/mute"
import { noteOwned } from "~/live/owned"
import { usePrefs } from "~/live/prefs"
import { useNewsHere } from "~/live/question-count"
import { stateIn } from "~/agent-state"
import { busyOf, reachedOf, receiptsOf, withReceipts } from "~/live/receipts"
import { checkpointRoundOf } from "~/live/checkpoints"
import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { arrivals } from "~/live/persona-later"
import { asidesRead, firstMarks, isGeneral, lastIn, markRead, readPlace, seenByThread } from "~/live/seen-place"
import { passed, useIsNew } from "~/live/late"
import { followsIn, threadSeenKey, threadsOf } from "~/live/threads"
import { useRolesWait } from "~/live/role-seats"
import { closeOpened, markGone, publish, staying, type Run } from "~/live/store"
import { useWakes } from "~/live/wakes"
import { useSharedHere } from "~/live/shared"
import { useMarksSync } from "~/live/read-sync"
import { BackInBox, dailyLimit, refusal } from "~/live/refused"
import { myUsage } from "~/live/usage"
import { loadUsage, showLimit } from "~/usage/store"
import { arrived, attached, backWords, composerKey, giveBack, holdsLine, onlyDirect, takeReturned, useRestored } from "~/chat/drafts"
import { answerOf, sameness, withReply } from "~/chat/returned"
import { takeOutBlock } from "~/chat/doc/give-back"
import { stashText } from "~/chat/stash"
import { useShown } from "~/live/shown"
import { aimAt, dmRoomFor, dmsOnce } from "~/live/dm"
import { discardLine, lineToBox, refusedBack, useBackToBox } from "~/live/back-to-box"
import { freeOf, specAsksOf, specsOf } from "~/live/specs"
import { clock, useNow } from "~/kit/time"
import type { Channel, Held, SendExtras, Where } from "~/model"
import { openAsks } from "~/needs/open"

const ADMIT_SPAWNED_MS = 1_500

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

export function sendOptions(state: ChannelState, messages: readonly Wire[], me: string, where: Exclude<Where, { kind: "theirs" }>, body: string, opts: Omit<SendExtras, "images">): SendOptions {
  const names = new Set([...state.members.values()].filter((m) => m.active && m.name !== me).map((m) => m.name))
  const re = opts.replyTo ?? opts.inThread
  const target = opts.replyTo !== undefined ? messages.find((m) => m.seq === opts.replyTo) : undefined
  const mentioned = named(body, names)
  const author = target?.from ?? (opts.replyTo === undefined ? undefined : opts.replyFrom)
  const to = mentioned.length ? mentioned : author !== undefined && author !== me ? [author] : undefined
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
  if (where.room === GENERAL_ROOM) return base
  const wire = wireRoom(state, where.room)
  return wire.spec !== undefined ? { ...base, ...(re === undefined ? { re: [wire.spec] } : {}) } : { ...base, room: where.room }
}

export function inDoc({ state, me, messages, savedPlaces }: Pick<Run, "state" | "me" | "messages" | "savedPlaces">, where: Exclude<Where, { kind: "theirs" }>, opts: SendExtras): SendExtras {
  if (!opts.block) return opts
  const { block, ...rest } = opts
  const thread = docThread(where.kind === "dm" ? dmPlace(me, where.with) : where)
  const answered = opts.replyTo ?? opts.inThread
  if (where.kind === "task" && answered !== undefined && answered > 0) {
    const m = messages.find((x) => x.seq === answered)
    const room = m && surelyIn(state, savedPlaces, m)
    if (room === undefined || !docTakesRoom(state, thread, room)) return rest
  }
  if (block.th) return opts
  const th = state.docs.get(thread)
  return th ? { ...rest, block: { th, id: block.id } } : rest
}

export function withDmRoom(opts: SendExtras, had: Pending | undefined, state: ChannelState, me: string, where: Where): SendExtras {
  if (where.kind !== "dm") return opts
  const aim = opts.aim ?? (had ? had.aim : aimAt(state, where.with))
  const room = opts.dmRoom ?? had?.dmRoom ?? (aim?.person ? dmRoomFor(state, me, aim.pk) : undefined)
  return { ...opts, ...(aim ? { aim } : {}), ...(room === undefined ? {} : { dmRoom: room }) }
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
    arrived: allIn,
    synced,
    send,
    refreshRequests,
    refreshRoster,
    foldFrom,
    savedPlaces,
    marks,
    pkOf,
    github,
    older,
    docLines,
    keepDocLines,
  } = live
  const messages = useMemo(() => withReach(reach, shownWire, state.openAsks), [reach, shownWire, state.openAsks])
  const since = shownWire[0]?.seq
  const partial = startsLate(reach, shownWire)
  const me = member.identity.name
  const roomId = member.access.roomId
  const code = member.code
  const reader = readerOf(roomId, member.identity.pk)
  const seen = useSeen(reader)
  const wakes = useWakes(roomId)
  const elsewhere = useSharedHere(roomId)
  const newMembers = useNewMembers(roomId)
  const newPowers = useNewPowers(roomId)
  const pictures = usePictures(code, ch, shownWire)
  useMarksSync(ch, reader, caughtUp)
  const known = useKnownChannels()
  const icon = iconUrl(useIcons().get(roomId) ?? null)
  const owner = ownerOf(roomId, member.identity.pk)
  const pending = useSyncExternalStore(watchUnsent, () => unsentIn(owner))
  const setPending = useCallback(
    (change: (list: Pending[]) => Pending[]) => {
      if (!hasLeft(owner, member.at)) changeUnsent(owner, change)
    },
    [owner, member.at]
  )
  const holds = useCallback((id: string) => unsentIn(owner).some((p) => p.id === id), [owner])
  useEffect(() => void openUnsent(member), [member])
  useBackToBox(owner, pending)
  const [inTurn] = useState(sendsInTurn)
  const [dmOnce] = useState(dmsOnce)
  const shown = useShown()

  usePublishFace(state, me, connection === "live", send)
  const facts = useMemo(() => factsOf({ facts: state.facts }), [state.facts])
  const turns = useMemo(() => turnsOf(messages), [messages])
  const joined = useMemo(
    () => peopleOf(state, roster, online, me, wakes, asleep).map((p) => (elsewhere.has(p.name) ? { ...p, sharesElsewhere: elsewhere.get(p.name) ?? [] } : p)),
    [state, roster, online, me, wakes, asleep, elsewhere]
  )
  const leadSeat = state.lead ? state.members.get(state.lead) : undefined
  const line = useLeadLine(roomId, leadSeat?.kind === "agent" ? leadSeat.name : undefined, leadSeat?.pk, roster.find((m) => m.active && m.pk === leadSeat?.pk)?.from?.pk)
  const leadHere = connection !== "live" && line.reach?.takes ? state.lead : null
  const shownPeople = useMemo(() => reachableHere(joined, leadHere), [joined, leadHere])
  const people = useKept(useStarting(shownPeople, facts), nameOf)
  const former = useKept(
    useMemo(() => formerOf(state, me), [state, me]),
    nameOf
  )
  const nicknames = useStable(useMemo(() => namesIn(state), [state]))
  const pins = usePinsHere(requests)
  const asks = useMemo(() => asksOf(state, messages, me, isOwner, requests, roster, pins), [state, messages, me, isOwner, requests, roster, pins])
  const directImages = line.reach?.takes ? line.reach.images : undefined
  const restored = useRestored()
  const mine = useMemo(
    () => new Set(pending.some((p) => owedAgain(p) && p.id) ? [...messages.flatMap((m) => (m.from === me ? [m.id] : [])), ...line.turns.map((x) => x.id)] : []),
    [pending, messages, me, line.turns]
  )
  const unsent = useMemo(() => landedOut(pending, mine), [pending, mine])
  useEffect(() => {
    if (unsent !== pending) setPending((list) => landedOut(list, mine))
  }, [unsent, pending, mine, setPending])
  const [cache] = useState(rowCache)
  const channelRows = useMemo(() => messagesOf(state, messages, me, asks.askOf, pictures, unsent, cache, savedPlaces), [state, messages, me, asks.askOf, pictures, unsent, cache, savedPlaces])
  const rows = useMemo(() => {
    void restored
    return withTurns(channelRows, messages, line.turns, { me, lead: state.lead ?? undefined }, (id) => attached.get(turnImages(code, id)) ?? [])
  }, [channelRows, messages, line.turns, me, state.lead, code, restored])
  useEffect(() => {
    for (const x of line.turns) if (x.payload.imgs && (x.copy.state === "published" || x.session === "withdrawn") && attached.has(turnImages(code, x.id))) attached.delete(turnImages(code, x.id))
  }, [line.turns, code, restored])
  const busy = useMemo(() => busyOf(people), [people])
  const agentsNow = useMemo(() => new Map(people.flatMap((p) => (p.kind === "agent" ? [[p.name, stateIn({ facts }, p)] as const] : []))), [people, facts])
  const reached = useMemo(() => reachedOf(online, (name) => agentsNow.get(name), answered, state.lead), [online, agentsNow, answered, state.lead])
  const receipts = useMemo(() => receiptsOf(state, shownWire, me, marks, pkOf, clock, busy, undefined, reached), [state, shownWire, me, marks, pkOf, busy, reached])
  const mapped = useMemo(() => kept(code, withReceipts(rows, receipts)), [code, rows, receipts])
  const leftOut = useKept(useMemo(() => (isOwner ? leftOutOf(state, shownWire, me) : []), [isOwner, state, shownWire, me]))
  const listed = useTasksNow(state, asks.held, me, messages)
  const board = useBoard(state)
  const tick = useNow(TASK_TICK_MS)
  const taskGroups = useMemo(() => groupsOf(board, me, tick), [board, me, tick])
  const specs = useMemo(() => specsOf(board, me), [board, me])
  const free = useStable(useMemo(() => freeOf(board, agentsNow), [board, agentsNow]))
  const everyAsk = useKept(
    useMemo(() => [...asks.asks, ...specAsksOf(specs)], [asks.asks, specs]),
    idOf
  )
  const settled = useKept(asks.settled, idOf)
  const from = roomsFrom(reader)
  const { muted } = usePrefs()
  const split = !!state.lead
  const asidesAt = useAsidesFrom(reader)
  const together = useTogetherAt(reader)
  const here = useShownHere(reader)
  const writer = useMemo(() => (split || asidesAt !== undefined ? writtenAside(state, messages) : undefined), [split, asidesAt, state, messages])
  const asideOf = useMemo(() => (split && writer ? apartFrom(state.lead, state, writer) : undefined), [split, writer, state])
  const asideRead = useMemo(() => (!writer || asidesAt === undefined ? undefined : asideReadIn(writer, seen, asidesAt, together, here)), [writer, asidesAt, together, here, seen])
  const isNew = useIsNew(reader, "place", seen, state.deleted)
  const isNewReply = useIsNew(reader, "thread", seen, state.deleted)
  const rooms = useKept(
    useMemo(
      () => roomsOf(state, messages, me, seen, from, asideOf, asideRead, isNew).map((r) => (isMuted(muted, code, r.id) ? { ...r, muted: true as const } : r)),
      [state, messages, me, seen, from, asideOf, asideRead, isNew, muted, code]
    ),
    idOf
  )
  const directs = useKept(
    useMemo(() => directsOf(state, messages, me, seen, asideOf, asidesAt ?? Number.POSITIVE_INFINITY, together, here, isNew), [state, messages, me, seen, asideOf, asidesAt, together, here, isNew])
  )
  const taskMentions = useStable(useMemo(() => taskMentionsOf(state, messages, me, seen, from, isNew), [state, messages, me, seen, from, isNew]))
  const tasks = useMemo(
    () =>
      listed.map((task) => {
        const mentions = taskMentions.get(task.id)
        return mentions ? { ...task, mentions } : task
      }),
    [listed, taskMentions]
  )
  const threads = useKept(useMemo(() => threadsOf(state, messages, me, seen, from, isNewReply), [state, messages, me, seen, from, isNewReply]))
  const follows = useMemo(() => followsIn(seen), [seen])
  const theirs = useKept(useMemo(() => theirsOf(state, messages, me), [state, messages, me]))
  const others = useMemo(() => people.filter((p) => !p.you), [people])
  const title = channelTitle(
    { name: known.find((c) => c.code === code)?.name ?? member.name },
    others.length ? { from: "", text: "", ts: 0, people: others.map((p) => p.display ?? p.name) } : loadRecent(code)
  )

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
  const pendingStart = usePendingStart(code, state.lead, isOwner && rosterIn)
  const startingSince = isOwner ? pendingStart : undefined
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
      ...(directImages === undefined ? {} : { direct: { images: directImages } }),
      ...(line.detour ? { detour: line.detour } : {}),
      ...(startingSince !== undefined ? { starting: startingSince } : {}),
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
      ...(state.mainLeadOnly ? { mainLeadOnly: true as const } : {}),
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
      ...(partial ? { partial: true as const } : {}),
      ...(leftOut.length ? { leftOut } : {}),
      tasks,
      taskGroups,
      ...(specs.length ? { specs } : {}),
      ...(turns.length ? { turns } : {}),
      ...(state.specsOnly !== null ? { specsOnly: true as const } : {}),
      free,
      asks: everyAsk,
      ...(settled.length ? { settled } : {}),
      connection,
      docs,
      ...(ready ? {} : { loading: true }),
      ...(rosterIn ? {} : { rosterPending: true as const }),
      ...(ready && !allIn ? { behind: true as const } : {}),
    }),
    [
      code,
      title,
      docLines,
      icon,
      isOwner,
      me,
      state.lead,
      directImages,
      line.detour,
      startingSince,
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
      state.mainLeadOnly,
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
      partial,
      messages,
      leftOut,
      tasks,
      taskGroups,
      specs,
      turns,
      state.specsOnly,
      free,
      everyAsk,
      settled,
      connection,
      docs,
      ready,
      rosterIn,
      allIn,
      trusted,
    ]
  )

  const dmFrom = useMemo(
    (): DmFrom => ({ ch, me, messages, send, state, savedPlaces, roster, settled: ready && rosterIn && caughtUp, dmOnce }),
    [ch, me, messages, send, state, savedPlaces, roster, ready, rosterIn, caughtUp, dmOnce]
  )
  const [landing] = useState(() => new Landing())
  useEffect(() => landing.saw({ messages, turns: line.turns, lead: leadSeat?.name, from: dmFrom }), [landing, messages, line.turns, leadSeat?.name, dmFrom])
  useEffect(() => landing.opens(), [landing])

  const comesBack = useCallback(
    (text: string, extras: SendExtras): SendExtras => {
      if (extras.id !== undefined || extras.held !== undefined || !extras.box) return extras
      const before = takeReturned(extras.box.key)
      if (!before) return extras
      setPending((list) => list.filter((p) => p.id !== before.id))
      const { id, aim, dmRoom, direct, same } = before
      const isSame = same === undefined || same === sameness(text, extras.images, extras.replyTo !== undefined && extras.replyTo > 0 ? extras.replyTo : answerOf(before))
      return withReply({ ...(isSame ? { id } : {}), ...(aim ? { aim } : {}), ...(dmRoom === undefined ? {} : { dmRoom }), ...(direct ? { direct } : {}), ...extras }, before)
    },
    [setPending]
  )

  const post = useCallback(
    async (where: Where, text: string, extras: SendExtras): Promise<number> => {
      if (where.kind === "theirs") throw new Error(t("live.channel.theirs"))
      if (extras.held !== undefined && !holds(extras.held)) throw new Error(t("live.channel.message.gone"))
      const body = text.trim()
      const again = typedAgain(landedOut(unsentIn(owner), mine), Date.now(), where, body, extras)
      const isLine = extras.box !== undefined && holdsLine(extras.box.key)
      const mineAgain = withReply(comesBack(body, extras), extras.held === undefined ? undefined : unsentIn(owner).find((p) => p.id === extras.held))
      const typed = extras.block?.id
      if (again && typed) queueMicrotask(() => takeOutBlock(typed, code))
      const meant = inDoc(dmFrom, where, again ? resendOf(again) : mineAgain)
      const id = meant.id ?? extras.held ?? newSendId()
      const had = unsentIn(owner).find((p) => p.id === id)
      const key = had?.key ?? nextUnsentKey()
      const opts = withDmRoom(aimed(meant, { messages, turns: line.turns, lead: leadSeat?.name }), had, state, me, where)
      const imgs = opts.images?.length ? { imgs: opts.images } : {}
      const plain = { ...sendOptions(state, messages, me, where, body, { ...opts, id }), ...imgs }
      const landed = new Set(messages.map((m) => m.seq))
      const next = rowOf(where, body, id, key, opts)
      const out = {
        ...(plain.to ? { to: plain.to } : {}),
        ...(plain.re ? { re: plain.re } : {}),
        ...(opts.replyId ? { reIds: [opts.replyId] } : {}),
        ...(opts.images?.length ? { images: opts.images } : {}),
      }
      setPending((list) =>
        capUnsent(
          withRow(
            list.filter((p) => (p.id === id || p.id !== extras.held) && (p.seq === undefined || !landed.has(p.seq))),
            opts.direct ? { ...next, direct: true as const } : next
          ),
          PENDING_MAX
        )
      )
      const goesDirect = !opts.inChannel && (opts.direct || takesDirect(line.reach ?? (await line.reachNow()), state.lead ?? undefined, where, out, opts))
      if (goesDirect) {
        localSeq({ id, from: me }, key)
        setPending((list) => list.map((p) => (p.key === key ? { ...next, direct: true as const } : p)))
        if (opts.images?.length) attached.set(turnImages(code, id), opts.images)
        await keptOrBoxed(owner, next)
        const stopped = stoppedBy(owner, id, extras.byItself)
        if (stopped !== null) {
          attached.delete(turnImages(code, id))
          throw new Error(stopped)
        }
        const sent = await line.send({ id, body, ...out })
        if (sent === "taken") {
          setPending((list) => list.filter((p) => p.key !== key))
          if (opts.box) arrived(opts.box.key, id)
          return -key
        }
        attached.delete(turnImages(code, id))
        if (sent === "unsure" || opts.direct) {
          const why = t("live.channel.lead.no.answer")
          if (staysInBox(owner, next)) {
            if (opts.box) onlyDirect(opts.box.key, id)
            announce(sent === "unsure" ? t("live.unsent.unsure.in.box") : t("live.channel.not.sent", { why }), "error")
            throw new BackInBox(why)
          }
          setPending((list) => list.map((p) => (p.key === key ? { ...p, failed: why, ...(sent === "unsure" ? { unsure: true as const } : {}) } : p)))
          throw new Error(why)
        }
        setPending((list) => list.map((p) => (p.key === key ? next : p)))
      }
      return overRelay(member, next, {
        held: extras.held !== undefined,
        byItself: !!extras.byItself,
        from: { files: ch, state },
        line: again && typed ? { back: "gone" } : extras.id !== undefined || again || isLine ? { back: "box", isNew: isLine } : { back: "writer" },
        send: (stillGoes) => {
          const { replyId, replyFrom } = opts
          if (replyId === undefined || replyFrom === undefined) return inTurn(() => sendRow(dmFrom, owner, next, opts, plain, stillGoes))
          const options = (view: LiveView, found: SendExtras) => ({ ...sendOptions(view.from.state, view.messages, me, where, body, { ...found, id }), ...imgs })
          return sendReply(landing, { owner, row: next, opts: { ...opts, replyId, replyFrom }, options, inTurn, stillGoes })
        },
        refused: (words) => words,
        failed: (err, why, inBox) => {
          if (inBox) announce(t("live.channel.not.sent", { why }), "error")
          if (!dailyLimit(err)) return
          loadUsage(myUsage, true)
          showLimit(code)
        },
      })
    },
    [ch, state, messages, me, mine, inTurn, setPending, holds, comesBack, dmFrom, landing, leadSeat?.name, code, owner, line, member]
  )

  const discard = useCallback((key: number): Promise<void> => discardLine(member, key, { files: ch, state }), [member, ch, state])
  const holdLine = useCallback(
    (where: Where, text: string, extras: SendExtras): Held => {
      const isLine = extras.box !== undefined && holdsLine(extras.box.key)
      const meant = comesBack(text, extras)
      const id = extras.held ?? meant.id ?? newSendId()
      const had = unsentIn(owner).find((p) => p.id === id)
      const row = rowOf(where, text.trim(), id, had?.key ?? nextUnsentKey(), withDmRoom(aimed(meant, { messages, turns: line.turns, lead: leadSeat?.name }), had, state, me, where))
      setPending((list) => withRow(list, row))
      void keptOrBoxed(owner, row)
      const giveBack: Held["giveBack"] = async (why, place) => {
        if (!isLine && !row.box) return void (await returnUnsent(owner, id, why, place))
        setPending((list) => list.map((p) => (p.id === id ? { ...row, failed: why, byHand: true as const } : p)))
        if (!isLine) {
          const placed = await refusedBack(member, id, { files: ch, state }, why)
          return announce(placed ? backWords(why, placed, 0) : t("live.channel.not.sent", { why }), "error")
        }
        await lineToBox(member, id, { files: ch, state }, why, "retry").catch((err: unknown) => announce(err instanceof Error ? err.message : why, "error"))
      }
      return { id, giveBack }
    },
    [setPending, comesBack, owner, member, ch, messages, line, leadSeat?.name, state, me]
  )
  const landsAt = useCallback((where: Where, re: number, held: string | undefined) => landedAt(landing, owner, where, re, held), [landing, owner])
  const [pace] = useState(() => new Pace())
  const goAgain = useCallback(
    async (key: number, byItself: boolean): Promise<number> => {
      const list = unsentIn(owner)
      const p = list.find((x) => x.key === key)
      if (p?.lostImages && !(await withoutLost(owner, p.id))) {
        if (holds(p.id)) announce(t("live.run.failed", { what: t("live.actions.not.sent"), why: t("live.unsent.not.removed") }), "error")
        return -key
      }
      try {
        const seq = await retryUnsent(list, key, post, byItself)
        if (p) pace.landed(p)
        return seq
      } catch (err) {
        if (refusal(err) === null && p) pace.failed(p, Date.now())
        throw err
      }
    },
    [owner, post, holds, pace]
  )
  const retry = useCallback((key: number) => goAgain(key, false), [goAgain])
  const late = lateFrom(pending)
  useEffect(() => {
    if (late === null) return
    const timer = setTimeout(() => setPending((list) => tooLate(list, Date.now())), Math.max(0, late - Date.now()))
    return () => clearTimeout(timer)
  }, [late, setPending])
  const relayUp = connection === "live"
  const leadUp = !!line.reach?.takes
  const canGo = (p: Pending): boolean => (p.direct ? leadUp : relayUp)
  const dueAt = (p: Pending): number => (canGo(p) ? pace.dueAt(p) : Infinity)
  const resend = useEffectEvent(() => resendDue(owner, Date.now(), (key) => goAgain(key, true), mine, dueAt))
  const nextIn = useEffectEvent(() => nextResend(owner, Date.now(), dueAt))
  const cameBack = useEffectEvent((route: "relay" | "lead") => pace.cameBack(route, unsentIn(owner)))
  useEffect(() => {
    if (relayUp) cameBack("relay")
  }, [relayUp])
  useEffect(() => {
    if (leadUp) cameBack("lead")
  }, [leadUp])
  const owed = pending
    .filter((p) => owedAgain(p) && canGo(p))
    .map((p) => p.key)
    .join()
  useEffect(() => {
    if (!owed) return
    let over = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const turn = async () => {
      await resend()
      const wait = over ? null : nextIn()
      if (wait !== null) timer = setTimeout(() => void turn(), wait)
    }
    void turn()
    return () => {
      over = true
      clearTimeout(timer)
    }
  }, [owed])

  const takeBack = useCallback(
    async (id: string): Promise<void> => {
      const turn = line.turns.find((x) => x.id === id)
      if (!turn) throw new Error(t("live.channel.message.gone"))
      const images = attached.get(turnImages(code, id)) ?? []
      const got = await line.withdraw(turn)
      if ("refused" in got) throw new Error(got.refused === "too_late" ? t("live.channel.already.read") : got.why)
      attached.delete(turnImages(code, id))
      giveBack(composerKey(code, { kind: "room", room: GENERAL_ROOM }), turn.payload.body, images, stashText)
    },
    [line, code]
  )

  const run = useMemo(
    (): Run => ({
      code,
      roomId,
      me,
      isOwner,
      synced,
      ch,
      state,
      savedPlaces,
      messages,
      roster,
      requests,
      send,
      post,
      hold: holdLine,
      landsAt,
      retry,
      discard,
      takeBack,
      refreshRequests,
      refreshRoster,
      foldFrom,
      older,
      keepDocLines,
    }),
    [
      code,
      roomId,
      me,
      isOwner,
      synced,
      ch,
      state,
      savedPlaces,
      messages,
      roster,
      requests,
      send,
      post,
      holdLine,
      landsAt,
      retry,
      discard,
      takeBack,
      refreshRequests,
      refreshRoster,
      foldFrom,
      older,
      keepDocLines,
    ]
  )

  useLayoutEffect(() => staying(code), [code])
  useLayoutEffect(() => {
    if (!gone) return publish({ code, channel, run })
    markGone({ code, title, why: gone, ...(keptWhenLost(code, gone) ? { lost: true as const } : {}) })
    closeOpened(code)
  }, [code, channel, run, gone, title])
  useLayoutEffect(() => () => closeOpened(code), [code])

  useEffect(() => {
    if (ready) noteOwned(code, isOwner)
  }, [ready, code, isOwner])

  const admitSpawned = useEffectEvent(() => {
    void import("~/live/coordinator").then(({ admitSpawned: admit }) => admit(run)).catch(() => {})
  })
  const rolesWait = useRolesWait(code) && synced
  const spawning = isOwner && (rolesWait || requests.some((r) => r.kind === "agent"))
  useEffect(() => {
    if (!spawning || !ready) return
    admitSpawned()
    const timer = setInterval(admitSpawned, ADMIT_SPAWNED_MS)
    return () => clearInterval(timer)
  }, [spawning, ready])

  useEffect(() => {
    if (!isOwner || !ready || connection !== "live") return
    void import("~/live/manage")
      .then((m) => (m.takeFresh(code) ? Promise.all([m.setTapToAnswer(code, true), m.setMainLeadOnly(code, true)]) : undefined))
      .catch(() => {
        // The switches stay off; the owner turns them on in the channel's settings.
      })
  }, [isOwner, ready, connection, code])

  const firstVisit = useRef(Object.keys(seenIn(reader)).length === 0)
  useEffect(() => {
    if (!firstVisit.current || !messages.length) return
    firstVisit.current = false
    markSeenIn(reader, firstMarks(state, messages, me))
    settleUnopened(reader, messages.at(-1)?.seq ?? 0)
  }, [firstVisit, messages, state, reader, me])

  useEffect(() => {
    if (!firstVisit.current) splitAsides(reader)
  }, [messages, reader])
  const takenOver = useRef(false)
  useEffect(() => {
    if (takenOver.current || !caughtUp || !writer || asidesAt === undefined) return
    takenOver.current = true
    markRead(reader, asidesRead(messages, state, me, seenIn(reader), writer, asidesAt), messages)
  }, [caughtUp, writer, asidesAt, messages, state, me, reader, ch])

  useEffect(() => {
    for (const { name, persona } of arrivals(code, people))
      void import("~/live/manage")
        .then((m) => m.setPersona(code, name, persona))
        .catch((e: unknown) => announce(t("live.channel.persona.not.set", { name, why: e instanceof Error ? e.message : String(e) }), "error"))
  }, [code, people])

  const where = view.where
  const lastHere = useMemo(() => (where ? lastIn(messages, state, me, where, asideOf) : 0), [messages, state, me, where, asideOf])
  useEffect(() => {
    if (!where || !lastHere || !shown) return
    readPlace(reader, state, where, me, lastHere, messages, split ? writer : undefined)
    if (!split && caughtUp && isGeneral(where)) readTogether(reader, lastHere)
  }, [where, lastHere, reader, ch, me, shown, messages, state, writer, split, caughtUp])
  const openThread = view.thread
  const lastInThread = useMemo(() => (openThread === null ? 0 : (threads.find((t) => t.root === openThread)?.lastSeq ?? 0)), [openThread, threads])
  useEffect(() => {
    if (openThread === null || !lastInThread || !shown) return
    markSeenIn(reader, { ...seenByThread(messages, state, me, openThread, seenIn(reader)), [threadSeenKey(openThread)]: lastInThread })
    passed(reader, messages, lastInThread, "thread", (m) => m.seq === openThread || state.threadOf.get(m.seq) === openThread)
  }, [openThread, lastInThread, reader, shown, messages, state, me])
  const task = view.task
  const lastInTask = useMemo(() => (task === null ? 0 : (state.places.get(placeKey({ kind: "task", task }))?.last ?? 0)), [task, state.places])
  useEffect(() => {
    if (task !== null && lastInTask && shown) readPlace(reader, state, { kind: "task", task }, me, lastInTask, messages)
  }, [task, lastInTask, reader, shown, state, me, messages])

  const needs = useMemo(() => openAsks({ asks: everyAsk }).length, [everyAsk])
  const top = Math.max(live.head, messages.at(-1)?.seq ?? 0)
  const unreadHere = rooms.reduce((n, r) => n + (r.muted ? r.mentions : r.unread), 0) + directs.reduce((n, d) => n + d.unread, 0)
  const mentionsHere = rooms.reduce((n, r) => n + r.mentions, 0) + directs.reduce((n, d) => n + d.unread, 0) + [...taskMentions.values()].reduce((n, k) => n + k, 0)
  useNewsHere({ room: roomId, unread: unreadHere, needs, mentions: mentionsHere, top, shown, whole: allIn })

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
