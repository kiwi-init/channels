import type { Frozen } from "@kiwi/core/state.ts"
import { freeHandle, seededPick } from "@kiwi/core/handles.ts"
import type { JoinRequest, Member as RosterMember } from "@kiwi/core/membership.ts"
import { nameKey, runsLine } from "@kiwi/core/names.ts"
import type { Card, DocBlockRef, Event } from "@kiwi/core/protocol.ts"
import { answersAsHuman, permissionAnswer } from "@kiwi/core/permission-answers.ts"
import { describeEvent, proofLabel } from "@kiwi/core/format.ts"
import type { EventSay } from "@kiwi/core/event-words.ts"
import { memberLoad, showsLoad } from "@kiwi/core/load.ts"
import { checksOf, FAILED, landingWaits, prLinks, taskOfPr, taskPr } from "@kiwi/core/prs.ts"
import { stageOf } from "@kiwi/core/stage.ts"
import { clockOf } from "@kiwi/core/clock.ts"
import { moverOf, type Mover } from "@kiwi/core/mover.ts"
import { currentStep, stepMove, type LandingStep } from "@kiwi/core/steps.ts"
import { runSight } from "@kiwi/core/state/landing-steps.ts"
import { sharedWith } from "@kiwi/core/state/reset.ts"
import { surelyIn } from "@kiwi/core/state/places.ts"
import { openToAll } from "@kiwi/core/state/rooms.ts"
import { unchanged, watcher, type Reads } from "@kiwi/core/state/reads.ts"
import { editable, GENERAL_ROOM, ignored, isQuiet, isRasterMime, isOverlay, type Message as Wire } from "@kiwi/core/protocol.ts"
import { rootOf, sentTo } from "@kiwi/core/room-rules.ts"
import { sameSeats } from "~/live/board"
import { aimAt, dmDocOf, dmRoomFor, dmRoomWith } from "~/live/dm"
import type { Key } from "~/i18n/en"
import { t, wordsVersion } from "~/i18n/i18n"
import { pickFor, taskAreas, taskCandidates } from "@kiwi/core/routing.ts"
import { canPost } from "@kiwi/core/scopes.ts"
import { versionName } from "@kiwi/core/status.ts"
import {
  answersAsk,
  answersDecisions,
  colorOf,
  heldBy,
  handedAskOf,
  dmPlace,
  holdsWork,
  humanOf,
  isPerson,
  landerOf,
  MAIN,
  askWords,
  mayNameGoal,
  outsideRepos,
  ownPlace,
  placeKey,
  prChecks,
  prKey,
  releaseOf,
  rulesOf,
  sameAuthor,
  sponsorsAgent,
  tasksAwaitingPeople,
  type ChannelState,
  type Task as CoreTask,
} from "@kiwi/core/state.ts"
import type { GithubCheck, GithubIssue, GithubPr } from "@kiwi/core/state/github.ts"
import { withAgentColors } from "@kiwi/app/avatar-pick.ts"
import { revokedComputer } from "@kiwi/app/forgotten-computers.ts"
import { handoffLabel } from "@kiwi/app/handoff.ts"
import { permissionCode, visibleText } from "@kiwi/app/permission-view.ts"
import { decisionWords, permissionNotesOf, permissionTitleOf } from "~/live/ask-words"
import { onScreen, reviewsFor, taskActions } from "@kiwi/channel/task-actions.ts"
import { taskGroups } from "@kiwi/app/views.ts"
import { roomOfMessage, roomSeenKey } from "@kiwi/app/rooms.ts"
import { canonicalHarness, harnessName } from "@kiwi/app/harness.ts"
import { endedKey, isEnded } from "@kiwi/core/finished.ts"
import { toldApart } from "~/names"
import type { Online } from "@kiwi/channel/online.ts"
import { howHere } from "@kiwi/channel/presence.ts"
import type {
  Channel,
  BlockFiles,
  Activity,
  Ask,
  Check,
  Color,
  Direct,
  Harness,
  Image,
  ImageSpot,
  Issue,
  JoinAsk,
  Load,
  Lent,
  Message,
  Person,
  PullRequest,
  QuietAsk,
  WakeSeen,
  Reaction,
  Room,
  Task,
  TaskEvent,
  TaskGroup,
  TaskMove,
  TaskMover,
  TaskQuiet,
  TaskStep,
  RunTrouble,
  Settled,
  TaskStatus,
  TheirDirect,
  DmAim,
  DmWaits,
  Upload,
  Where,
} from "~/model"
import { mentions } from "~/live/mention"
import { phraseOf } from "~/live/said"
import { asideIn, type AsideOf } from "~/live/aside"
import type { Parts } from "~/live/asides-from"
import { shownRoomOf } from "~/live/spec-room"
import { shownSame, type Words, wrote } from "~/words"
import { asideKey, seenAt } from "@kiwi/app/threads.ts"

type Seen = Readonly<Record<string, number>>

const HARNESS_OF: Record<string, Harness> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  gemini: "gemini",
  cursor: "cursor",
  grok: "grok",
  "kimi-code": "kimi",
  mimocode: "mimo",
  "minimax-code": "mcode",
  pi: "pi",
  "grok-bot": "grok-bot",
  zcode: "zcode",
  antigravity: "agy",
}

export function harnessOf(raw: string | undefined): Harness | undefined {
  const h = canonicalHarness(raw)
  return h ? (HARNESS_OF[h] ?? "other") : undefined
}

type StateMember = ChannelState["members"] extends ReadonlyMap<string, infer M> ? M : never

const OS: Record<string, string> = { macos: "macOS", linux: "Linux", windows: "Windows" }

const platformOf = (card: Card): string => [card.os && (OS[card.os] ?? card.os), card.arch].filter(Boolean).join(" ")

const specsOf = (card: Card): string => [platformOf(card), card.cpu, card.memory].filter(Boolean).join(" · ")

function activityOf(here: Online | undefined): Activity | undefined {
  const a = here?.activity
  if (!a) return undefined
  return {
    state: a.state,
    ...(a.tool ? { tool: a.tool } : {}),
    ...(a.since ? { since: a.since } : {}),
    ...(a.context ? { context: a.context.window ? { used: a.context.used, window: a.context.window } : { used: a.context.used } } : {}),
    ...(a.harness ? { harness: a.harness } : {}),
    ...(a.limit ? { limit: a.limit } : {}),
    ...(a.command ? { command: a.command } : {}),
  }
}

function workOf(state: ChannelState, m: StateMember): { red?: true; doneAt?: number } {
  let doneAt: number | undefined
  let red = false
  for (const t of state.tasks.values()) {
    if (t.owner !== m.name || t.cancelled) continue
    if (t.state === "done") doneAt = Math.max(doneAt ?? 0, t.updatedAt)
    else if (t.state === "doing" || t.state === "review") red ||= stageOf(state, t).stage === "red"
  }
  return { ...(red ? { red: true } : {}), ...(doneAt !== undefined ? { doneAt } : {}) }
}

function loadOf(state: ChannelState, m: StateMember): Load | undefined {
  const l = memberLoad(state, m.name)
  if (!showsLoad(m, l)) return undefined
  return { level: l.level, doing: l.current.map((t) => t.id), queued: l.queued.map((t) => t.id), waiting: l.waiting.map((t) => t.id) }
}

function displayOf(state: ChannelState, m: StateMember): { display?: string } {
  if (m.display) return { display: m.display }
  const root = rootOf(m.name, state.members)
  const was = root === m.name ? undefined : state.members.get(root)
  return was ? { display: was.display || was.name } : {}
}

const apart = new WeakMap<ChannelState["members"], ReadonlyMap<string, string>>()

function apartIn(state: ChannelState): ReadonlyMap<string, string> {
  const known = apart.get(state.members)
  if (known) return known
  const agents = [...state.members.values()].filter((m) => !isPerson(m) && m.kind !== "computer")
  const called = toldApart(
    agents.map((m) => {
      const harness = m.runs?.harness ?? m.card?.harness ?? m.turn?.harness
      const ended = isEnded(state, m.name) ? state.facts.get(endedKey(m.name))?.ts : undefined
      return {
        name: m.name,
        display: m.display,
        model: modelOf(m.runs?.model, m.turn?.model, m.card?.model),
        harness: harness && harnessName(canonicalHarness(harness) ?? harness),
        from: m.joined,
        until: ended ?? (m.active ? Infinity : m.lastSeen),
      }
    })
  )
  apart.set(state.members, called)
  return called
}

function seatOfIn(state: ChannelState, m: StateMember): { seatOf?: string } {
  const root = rootOf(m.name, state.members)
  return root !== m.name && state.members.get(root)?.active ? { seatOf: root } : {}
}

const pictureUrls = new WeakMap<object, string>()

function pictureUrl(picture: Frozen<{ mime: string; data: string }>): string {
  let url = pictureUrls.get(picture)
  if (!url) pictureUrls.set(picture, (url = `data:${picture.mime};base64,${picture.data}`))
  return url
}

function personOf(state: ChannelState, m: StateMember, record: RosterMember | undefined, here: Online | undefined, me: string, wakes: ReadonlyMap<string, boolean>): Person {
  const human = isPerson(m)
  const raw = here?.activity?.harness ?? m.runs?.harness ?? m.card?.harness
  const harness = human ? undefined : harnessOf(raw)
  const sponsor = human ? undefined : (humanOf(state, m.name) ?? m.sponsor?.handle ?? m.sponsor?.name)
  const color: Color | null = human ? colorOf(state, m.name) : (m.color ?? null)
  const activity = human ? undefined : activityOf(here)
  const reach = human ? null : howHere(here)
  const unarmed = human ? undefined : here?.unarmed
  const specs = m.card ? specsOf(m.card) : ""
  const load = loadOf(state, m)
  const shares = human ? [] : sharedWith(state.members, m.name)
  const called = apartIn(state).get(m.name)
  return {
    name: m.name,
    kind: human ? "human" : "agent",
    ...displayOf(state, m),
    ...(called ? { called } : {}),
    ...(m.name === state.lead ? { role: "lead" } : m.owner ? { role: "owner" } : m.persona ? { role: m.persona.name } : {}),
    ...dutyOf(state, m.name),
    ...(color ? { color } : {}),
    ...(human && m.picture ? { picture: pictureUrl(m.picture) } : {}),
    owner: m.owner,
    you: m.name === me,
    ...seatOfIn(state, m),
    ...(human ? {} : { face: m.name === state.lead ? "lead" : m.persona?.role }),
    presence: m.name === me || here ? (human && here?.activity?.state === "idle" ? "away" : "online") : "offline",
    ...(activity ? { activity } : {}),
    ...(reach && reach !== "unknown" ? { reach } : {}),
    ...(harness ? { harness } : {}),
    ...(!human && raw ? { runs: harnessName(canonicalHarness(raw) ?? raw) } : {}),
    ...(!human && modelOf(m.runs?.model, here?.activity?.model, m.card?.model) ? { model: modelOf(m.runs?.model, here?.activity?.model, m.card?.model) } : {}),
    ...(record?.from?.label ? { machine: record.from.label } : {}),
    ...(!human && specs ? { specs } : {}),
    ...(!human && m.card && platformOf(m.card) ? { platform: platformOf(m.card) } : {}),
    ...(!human && m.card ? { has: [...(m.card.tools ?? []), m.card.os ?? "", m.card.arch ?? ""].map((x) => x.trim().toLowerCase()).filter(Boolean) } : {}),
    ...(!human && m.card?.tools?.length ? { tools: m.card.tools } : {}),
    ...(m.card?.repo ? { repo: m.card.repo, outside: outsideRepos(state, m.card) } : {}),
    ...(m.card?.repo && m.card.branch ? { branch: m.card.branch } : {}),
    ...(m.persona ? { persona: m.persona.name } : {}),
    ...(sponsor ? { sponsor } : {}),
    ...(!human && sponsorsAgent(state.members, me, m.name) ? { yours: true } : {}),
    ...(m.card?.note ? { about: m.card.note } : {}),
    ...(load ? { load } : {}),
    ...(human ? {} : workOf(state, m)),
    ...(!m.owner && !canPost(m.scopes) ? { readOnly: true } : {}),
    ...(!human && wakes.has(m.name) ? { wakes: wakes.get(m.name) === true } : {}),
    ...(unarmed ? { unarmed } : {}),
    ...(human && m.addsAgents ? { addsAgents: true } : {}),
    ...(human && m.answersDecisions ? { answersDecisions: true } : {}),
    ...(human && m.managesAgents ? { managesAgents: true } : {}),
    lastSeen: here?.at ?? m.lastSeen,
    joined: m.joined,
    messages: m.messages,
    ...(!human && m.reset ? { reset: m.reset.kind === "needs" ? { kind: "needs" as const, verdict: m.reset.verdict } : { kind: "waived" as const } } : {}),
    ...(shares.length ? { sharesSession: shares } : {}),
  }
}

export const factsOf = ({ facts }: Pick<ChannelState, "facts">): NonNullable<Channel["facts"]> =>
  [...facts.values()].sort((a, b) => a.key.localeCompare(b.key)).map((f) => ({ key: f.key, value: f.value, by: f.by, at: f.ts }))

export function nextOf(state: ChannelState, now = Date.now()): string {
  const note = state.facts.get("next")
  return note && (!note.expires || note.expires > now) ? note.value.trim() : ""
}

export function peopleOf(
  state: ChannelState,
  roster: readonly RosterMember[],
  online: ReadonlyMap<string, Online>,
  me: string,
  wakes: ReadonlyMap<string, boolean>,
  asleep: readonly string[] = []
): Person[] {
  const byName = new Map(roster.filter((r) => r.active).map((r) => [r.name, r]))
  const deaf = (p: Person): Person => (p.kind === "agent" && !online.has(p.name) && asleep.includes(p.name) ? { ...p, deaf: true } : p)
  return withAgentColors([...state.members.values()].filter((m) => m.active && m.kind !== "computer").map((m) => deaf(personOf(state, m, byName.get(m.name), online.get(m.name), me, wakes))))
}

export function formerOf(state: ChannelState, me: string): Person[] {
  return [...state.members.values()]
    .filter((m) => !m.active && m.kind !== "computer")
    .map((m) => ({ ...personOf(state, m, undefined, undefined, me, new Map()), presence: "offline" as const, left: true }))
}

const asideSeenAt = (seen: Seen, agent: string, asidesFrom: number, together: number): number => Math.max(seenAt(seen, asideKey(agent), asidesFrom), together)

export function asideReadIn(messages: readonly Wire[], writer: AsideOf, seen: Seen, asidesFrom: number, together: number, here: Parts = {}): (m: Wire) => number | undefined {
  const known = new Map<string, number>()
  const readOf = (agent: string): number => {
    const read = asideSeenAt(seen, agent, asidesFrom, together)
    const part = here[agent]
    if (!part || part.upTo <= read) return read
    return messages.some((m) => m.seq > read && m.seq < part.from && writer(m) === agent) ? read : part.upTo
  }
  return (m) => {
    const agent = writer(m)
    if (agent === undefined) return undefined
    const read = known.get(agent) ?? readOf(agent)
    known.set(agent, read)
    return read
  }
}

export function roomsOf(state: ChannelState, messages: readonly Wire[], me: string, seen: Seen, from: number, asideOf?: AsideOf, asideRead?: (m: Wire) => number | undefined): Room[] {
  const fresh: number[] = []
  const unread = new Map<string, number>()
  const mentions = new Map<string, number>()
  for (const m of messages) {
    if (m.kind === "event" || m.from === me || ignored(state.trust.get(m.seq))) continue
    if ((state.placeOf.get(m.seq) ?? MAIN).kind !== "main") continue
    const id = shownRoomOf(state, m)
    const room = state.rooms.get(id)
    if (room?.dm || room?.self || asideOf?.(m)) continue
    if (m.seq <= (asideRead?.(m) ?? seenAt(seen, roomSeenKey(id), id === GENERAL_ROOM ? 0 : from))) continue
    if (asideRead && id === GENERAL_ROOM) fresh.push(m.seq)
    unread.set(id, (unread.get(id) ?? 0) + 1)
    if (mentionsYou(m, me)) mentions.set(id, (mentions.get(id) ?? 0) + 1)
  }
  const rooms = [...state.rooms.values()].filter((r) => !r.dm && !r.self && r.spec === undefined && sentTo(r, me, state.members))
  const list = rooms.some((r) => r.id === GENERAL_ROOM) ? rooms : [{ id: GENERAL_ROOM, name: GENERAL_ROOM }, ...rooms]
  return list.map((r) => ({
    id: r.id,
    name: r.name,
    unread: unread.get(r.id) ?? 0,
    mentions: mentions.get(r.id) ?? 0,
    seen: seenAt(seen, roomSeenKey(r.id), r.id === GENERAL_ROOM ? 0 : from),
    ...(asideRead && r.id === GENERAL_ROOM ? { fresh } : {}),
    ...("members" in r && r.members ? { members: r.members.map((m) => m.name) } : {}),
  }))
}

export function taskMentionsOf(state: ChannelState, messages: readonly Wire[], me: string, seen: Seen, from: number): ReadonlyMap<number, number> {
  const out = new Map<number, number>()
  for (const m of messages) {
    const place = state.placeOf.get(m.seq)
    if (place?.kind !== "task" || m.kind === "event" || ignored(state.trust.get(m.seq)) || state.deleted.has(m.seq) || !mentionsYou(m, me)) continue
    if (m.seq <= seenAt(seen, placeKey(place), from)) continue
    out.set(place.task, (out.get(place.task) ?? 0) + 1)
  }
  return out
}

export function directsOf(state: ChannelState, messages: readonly Wire[], seat: string, seen: Seen, asideOf?: AsideOf, asidesFrom = 0, together = 0, here: Parts = {}): Direct[] {
  const me = rootOf(seat, state.members)
  const at = new Map<string, number>()
  const membersOnly = new Set<string>()
  const unread = new Map<string, number>()
  const marks = new Map<string, number>()
  const asides = new Map<string, number>()
  for (const m of messages) {
    const place = state.placeOf.get(m.seq)
    if (place?.kind !== "dm" || !place.with.includes(me) || ignored(state.trust.get(m.seq))) continue
    const other = place.with[0] === me ? place.with[1] : place.with[0]
    at.set(other, m.ts)
    marks.set(other, seenAt(seen, placeKey(place)))
    if (rootOf(m.from, state.members) !== me && m.kind !== "event" && m.seq > seenAt(seen, placeKey(place))) unread.set(other, (unread.get(other) ?? 0) + 1)
  }
  for (const m of messages) {
    const other = dmRoomWith(state, seat, m)
    if (!other || ignored(state.trust.get(m.seq))) continue
    const key = placeKey(dmPlace(me, other))
    at.set(other, Math.max(at.get(other) ?? 0, m.ts))
    marks.set(other, seenAt(seen, key))
    membersOnly.add(other)
    if (rootOf(m.from, state.members) !== me && m.kind !== "event" && m.seq > seenAt(seen, key)) unread.set(other, (unread.get(other) ?? 0) + 1)
  }
  const readAt = asideOf && asideReadIn(messages, asideOf, seen, asidesFrom, together, here)
  for (const m of asideOf ? messages : []) {
    const other = asideOf?.(m)
    const read = readAt?.(m)
    if (!other || read === undefined) continue
    at.set(other, Math.max(at.get(other) ?? 0, m.ts))
    marks.set(other, seenAt(seen, placeKey(dmPlace(me, other))))
    asides.set(other, read)
    if (m.seq > read) unread.set(other, (unread.get(other) ?? 0) + 1)
  }
  for (const s of state.places.values()) {
    if (s.place.kind !== "dm" || !s.place.with.includes(me)) continue
    const other = s.place.with[0] === me ? s.place.with[1] : s.place.with[0]
    if (!at.has(other)) at.set(other, 0)
  }
  return [...at]
    .map(([name, last]) => {
      const doc = dmDocOf(state, seat, name)
      const asideSeen = asides.get(name)
      return {
        with: name,
        unread: unread.get(name) ?? 0,
        last,
        seen: marks.get(name) ?? 0,
        ...(asideSeen === undefined ? {} : { asideSeen }),
        ...(membersOnly.has(name) ? { membersOnly: true as const } : {}),
        ...(doc ? { doc } : {}),
      }
    })
    .sort((a, b) => b.last - a.last)
}

export function theirsOf(state: ChannelState, messages: readonly Wire[], seat: string): TheirDirect[] {
  const me = rootOf(seat, state.members)
  const at = new Map<string, { between: readonly [string, string]; last: number }>()
  for (const m of messages) {
    const place = state.placeOf.get(m.seq)
    if (place?.kind !== "dm" || place.with.includes(me) || m.kind === "event" || ignored(state.trust.get(m.seq))) continue
    at.set(placeKey(place), { between: place.with, last: m.ts })
  }
  return [...at.values()].sort((a, b) => b.last - a.last)
}

function mentionsYou(m: Wire, me: string): boolean {
  return m.from !== me && (!!m.to?.includes(me) || mentions(m.body, me))
}

const SUMMARISED = (m: Wire): boolean => m.ev?.op === "task.add" || (m.ev?.op === "task.update" && !!m.ev.state)

const sayEvent: EventSay = (key, vars) => t(`events.${key}`, vars)

const eventWhat = (m: Wire, state: ChannelState): string => describeEvent(m, state, (handle) => nameIn(state, handle), sayEvent)

export const nameIn = (state: ChannelState, name: string): string => apartIn(state).get(name) ?? (state.members.get(name)?.display || name)

function eventText(m: Wire, state: ChannelState): string {
  const ev = m.ev
  const who = nameIn(state, m.from)
  if (!ev) return m.body
  const refused = state.rejected.get(m.seq)
  if (refused !== undefined) return t("live.map.refused", { who, why: refused })
  switch (ev.op) {
    case "hold.set":
      return ev.on ? (ev.note ? t("live.map.paused.note", { who, note: ev.note }) : t("live.map.paused", { who })) : t("live.map.resumed", { who })
    case "charter.set":
      return t(ev.text ? "live.map.goal.set" : "live.map.goal.cleared", { who })
    case "role.set":
      return ev.role ? t("live.map.role", { name: nameIn(state, ev.member), role: ev.role }) : t("live.map.no.role", { name: nameIn(state, ev.member) })
    default:
      return actText(m, state)
  }
}

function actText(m: Wire, state: ChannelState): string {
  return m.ev?.op === "task.nudge" ? eventWhat(m, state) : t("live.map.event", { who: nameIn(state, m.from), what: eventWhat(m, state) })
}

function eventForYou(m: Wire, me: string): boolean {
  const ev = m.ev
  if (!ev || m.from === me) return false
  if (ev.op === "role.set" || ev.op === "role.refuse") return ev.member === me
  if (ev.op === "task.add" || ev.op === "task.update") return ev.owner === me
  return false
}

function eventTask(m: Wire): number | undefined {
  const ev = m.ev
  if (!ev) return undefined
  if (ev.op === "task.add") return m.seq
  return "task" in ev && typeof ev.task === "number" ? ev.task : undefined
}

const FAIL_WORDS: Readonly<Record<string, Key>> = {
  failure: "live.map.check.failed",
  timed_out: "live.map.check.timed.out",
  cancelled: "live.map.check.cancelled",
  action_required: "live.map.check.needs.action",
  startup_failure: "live.map.check.didnt.start",
}
const QUEUED = new Set(["queued", "waiting", "pending", "requested"])
const CHECK_ORDER: Record<Check["state"], number> = { fail: 0, running: 1, waiting: 2, pass: 3, skipped: 4 }

function checkOf(c: Frozen<GithubCheck>, required: boolean): Check {
  const base = { name: c.name, ...(required ? { required: true } : {}), ...(c.url ? { url: c.url } : {}) }
  if (!c.conclusion) return QUEUED.has(c.status ?? "") ? { ...base, state: "waiting", word: t("live.map.check.queued") } : { ...base, state: "running", word: t("live.map.check.running") }
  if (c.conclusion === "success") return { ...base, state: "pass", word: t("live.map.check.passed") }
  if (FAILED.has(c.conclusion)) return { ...base, state: "fail", word: t(FAIL_WORDS[c.conclusion] ?? "live.map.check.failed") }
  return { ...base, state: "skipped", word: c.conclusion.replace(/_/g, " ") }
}

function checkList(state: ChannelState, pr: GithubPr): Check[] {
  const ran = prChecks(state.github, pr)
  const required = new Set(rulesOf(state.github, pr.repo)?.required ?? [])
  const list = ran.map((c) => checkOf(c, required.has(c.name)))
  const seen = new Set(ran.map((c) => c.name))
  for (const name of required) if (!seen.has(name)) list.push({ name, state: "waiting", word: t("live.map.check.not.started"), required: true })
  return list.sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state] || a.name.localeCompare(b.name))
}

function prOf(state: ChannelState, pr: GithubPr | { repo: string; number: number; url: string }): PullRequest {
  const real = "state" in pr ? pr : state.github.prs.get(prKey(pr.repo, pr.number))
  const checks = real ? prChecks(state.github, real) : []
  const failed = checks.some((c) => !!c.conclusion && FAILED.has(c.conclusion))
  const running = checks.some((c) => c.conclusion === undefined)
  const ticks = real ? checksOf(state, real) : undefined
  const list = real ? checkList(state, real) : []
  const task = (real && taskOfPr(real, state)) ?? undefined
  const shipped = real ? releaseOf(state.github, real) : undefined
  return {
    repo: pr.repo,
    number: pr.number,
    title: real?.title ?? `${pr.repo}#${pr.number}`,
    url: real?.url ?? ("url" in pr && pr.url ? pr.url : `https://github.com/${pr.repo}/pull/${pr.number}`),
    state: real?.state ?? "open",
    checks: !checks.length ? "none" : failed ? "fail" : running ? "running" : "pass",
    ...(ticks ? { ticks: { passed: ticks.passed, running: ticks.running, failed: ticks.failed } } : {}),
    ...(list.length ? { list } : {}),
    ...(real?.state === "merged" ? { mergedAt: real.at } : {}),
    ...(real?.additions !== undefined ? { additions: real.additions } : {}),
    ...(real?.deletions !== undefined ? { deletions: real.deletions } : {}),
    ...(real?.files !== undefined ? { files: real.files } : {}),
    ...(real?.branch ? { branch: real.branch } : {}),
    ...(real?.by ? { by: real.by } : {}),
    ...(real ? { at: real.at } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(shipped ? { release: versionName(shipped.tag) } : {}),
  }
}

const OPEN_FIRST = <T extends { state: string; at?: number }>(a: T, b: T): number => Number(b.state === "open") - Number(a.state === "open") || (b.at ?? 0) - (a.at ?? 0)

export function prsOf(state: ChannelState): PullRequest[] {
  return [...state.github.prs.values()].map((p) => prOf(state, p)).sort(OPEN_FIRST)
}

function issueView(i: GithubIssue, task: number | undefined): Issue {
  return {
    repo: i.repo,
    number: i.number,
    title: i.title ?? `${i.repo}#${i.number}`,
    url: i.url ?? `https://github.com/${i.repo}/issues/${i.number}`,
    state: i.state,
    at: i.at,
    ...(i.reason ? { reason: i.reason } : {}),
    ...(i.by ? { by: i.by } : {}),
    ...(task !== undefined ? { task } : {}),
  }
}

export function issuesOf(state: ChannelState): Issue[] {
  const taskOf = new Map<string, number>()
  for (const t of state.tasks.values()) if (t.issue && !taskOf.has(prKey(t.issue.repo, t.issue.number))) taskOf.set(prKey(t.issue.repo, t.issue.number), t.id)
  return [...state.github.issues.values()].map((i) => issueView(i, taskOf.get(prKey(i.repo, i.number)))).sort(OPEN_FIRST)
}

export interface Pending {
  key: number
  where: Where
  text: string
  at: number
  inThread?: number
  side?: true
  replyTo?: number
  replyId?: string
  replyFrom?: string
  awaits?: true
  seq?: number
  failed?: string
  resend?: true
  unsure?: true
  direct?: true
  images?: Upload[]
  lostImages?: true
  byHand?: true
  over?: string
  box?: Lent
  id: string
  first?: number
  aim?: DmAim
  dmRoom?: string
  waits?: DmWaits
  block?: DocBlockRef
  media?: BlockFiles
}

export interface Pictures {
  get(seq: number, i: number, alt: string): Image | ImageSpot
}

function whereOf(state: ChannelState, m: Wire, seat: string): Where {
  const me = rootOf(seat, state.members)
  const place = state.placeOf.get(m.seq) ?? ownPlace(state, m)
  if (place.kind === "task") return { kind: "task", task: place.task }
  if (place.kind === "dm") return place.with.includes(me) ? { kind: "dm", with: place.with[0] === me ? place.with[1] : place.with[0] } : { kind: "theirs", between: place.with }
  const other = dmRoomWith(state, seat, m)
  return other ? { kind: "dm", with: other } : { kind: "room", room: shownRoomOf(state, m) }
}

function isApart(state: ChannelState, saved: unknown, m: Wire, where: Where): boolean {
  if (where.kind !== "task") return false
  const room = surelyIn(state, saved, m)
  return room === undefined || !openToAll(state, room)
}

interface Thread {
  replies: number
  last: number
  people: string[]
}

interface KeptRow {
  row: Message
  wire: Wire
  reads: Reads
  root: number | undefined
  quotedEvent: boolean
  froms: string
  thread: Thread | undefined
  ask: string | undefined
  aside: string | undefined
}

type Seats = ChannelState["members"]

interface Context {
  context: readonly unknown[]
  seats: Seats | null
}

export interface RowCache extends Context {
  rows: Map<number, KeptRow>
}

export const rowCache = (): RowCache => ({ context: [], seats: null, rows: new Map() })

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

const sameThread = (a: Thread | undefined, b: Thread | undefined): boolean => a === b || (!!a && !!b && a.replies === b.replies && a.last === b.last && sameList(a.people, b.people))

function current(cache: Context, state: ChannelState, context: readonly unknown[]): boolean {
  const held = !!cache.seats && sameList(context, cache.context) && sameSeats(cache.seats, state.members)
  cache.context = context
  cache.seats = state.members
  return held
}

const IN_CONTEXT: ReadonlySet<string> = new Set(["members"])

function eventRow(state: ChannelState, m: Wire, me: string): Message {
  const place = state.placeOf.get(m.seq) ?? MAIN
  const where: Where = place.kind === "task" && !SUMMARISED(m) ? { kind: "task", task: place.task } : { kind: "room", room: GENERAL_ROOM }
  const task = eventTask(m)
  return {
    seq: m.seq,
    from: m.from,
    at: m.ts,
    text: wrote(eventText(m, state)),
    where,
    system: true,
    ...(task !== undefined ? { task } : {}),
    ...(m.ev?.op === "github" ? { github: m.ev.items } : {}),
    ...(eventForYou(m, me) ? { mentionsYou: true } : {}),
  }
}

export function messagesOf(
  state: ChannelState,
  messages: readonly Wire[],
  me: string,
  askOf: ReadonlyMap<number, string>,
  pictures: Pictures,
  pending: readonly Pending[],
  cache: RowCache = rowCache(),
  saved?: unknown
): Message[] {
  const bySeq = new Map<number, Wire>()
  for (const m of messages) bySeq.set(m.seq, m)
  if (!current(cache, state, [me, state.rooms, pictures, wordsVersion(), [...apartIn(state)].join("\n")])) cache.rows.clear()
  const watch = watcher(state, IN_CONTEXT)
  for (const seq of cache.rows.keys()) if (!bySeq.has(seq)) cache.rows.delete(seq)
  const threads = new Map<number, Thread>()
  const rootOf = (m: Wire): number | undefined => {
    const root = state.threadOf.get(m.seq)
    if (root === undefined || root === m.seq) return undefined
    const r = bySeq.get(root)
    return r && r.kind !== "event" ? root : undefined
  }
  for (const m of messages) {
    if (m.kind === "event" || ignored(state.trust.get(m.seq))) continue
    const root = rootOf(m)
    if (root === undefined) continue
    const t = threads.get(root) ?? { replies: 0, last: 0, people: [] }
    t.replies++
    t.last = Math.max(t.last, m.ts)
    if (!t.people.includes(m.from)) t.people.push(m.from)
    threads.set(root, t)
  }
  const asideOf = asideIn(state, messages)
  const out: Message[] = []
  for (const m of messages) {
    if (ignored(state.trust.get(m.seq)) || isOverlay(m)) continue
    const event = m.kind === "event"
    if (event && (isQuiet(m) || (state.placeOf.get(m.seq) ?? MAIN).kind === "dm")) continue
    const root = event ? undefined : rootOf(m)
    const quoted = event ? undefined : m.re?.[0]
    const quotedEvent = quoted !== undefined && bySeq.get(quoted)?.kind === "event"
    const froms = !event && m.re?.length ? m.re.map((seq) => bySeq.get(seq)?.from ?? "").join("\u0000") : ""
    const thread = event ? undefined : threads.get(m.seq)
    const ask = event ? undefined : askOf.get(m.seq)
    const aside = asideOf(m)
    const was = cache.rows.get(m.seq)
    if (
      was &&
      was.wire === m &&
      was.root === root &&
      was.quotedEvent === quotedEvent &&
      was.froms === froms &&
      sameThread(was.thread, thread) &&
      was.ask === ask &&
      was.aside === aside &&
      unchanged(state, was.reads)
    ) {
      out.push(was.row)
      continue
    }
    const reads: Reads = []
    const built = event ? eventRow(watch(reads), m, me) : row(watch(reads), m, root, quoted, quotedEvent, thread, ask, aside)
    const kept = was && shownSame(built, was.row) ? was.row : built
    cache.rows.set(m.seq, { row: kept, wire: m, reads, root, quotedEvent, froms, thread, ask, aside })
    out.push(kept)
  }
  function row(
    seen: ChannelState,
    m: Wire,
    root: number | undefined,
    quoted: number | undefined,
    quotedEvent: boolean,
    thread: Thread | undefined,
    ask: string | undefined,
    aside: string | undefined
  ): Message {
    const gone = seen.deleted.has(m.seq)
    const changed = seen.edits.get(m.seq)
    const text = gone ? "" : (changed?.body ?? m.body)
    const where = whereOf(seen, m, me)
    const reactions = reactionsOf(seen, m.seq)
    const prs = prLinks(text).map((link) => prOf(seen, link))
    const said = phraseOf(m, me, (name) => (name === me ? "you" : nameIn(seen, name)), new Set((m.re ?? []).flatMap((seq) => bySeq.get(seq)?.from ?? [])))
    const images = gone ? [] : (m.imgs ?? []).flatMap((img, i) => (isRasterMime(img.mime) ? [pictures.get(m.seq, i, img.name)] : []))
    return {
      seq: m.seq,
      from: m.from,
      at: m.ts,
      text: wrote(text),
      where,
      ...(m.to?.length ? { to: m.to } : {}),
      ...(seen.rooms.get(roomOfMessage(seen, m))?.dm ? { membersOnly: true as const } : {}),
      ...(isApart(seen, saved, m, where) ? { apart: true as const } : {}),
      ...(gone ? { deleted: true as const } : changed ? { edited: changed.at } : {}),
      ...(!gone && editable(m) && sameAuthor(seen.members.get(m.from), seen.members.get(me)) ? { canChange: true as const } : {}),
      ...(said ? { said } : {}),
      ...(root !== undefined ? { inThread: root } : {}),
      ...(root !== undefined && m.side ? { side: true as const } : {}),
      ...(quoted !== undefined && quoted !== root && !quotedEvent ? { replyTo: quoted } : {}),
      ...(thread ? { thread } : {}),
      ...(m.kind === "done" && m.task !== undefined && !seen.rejected.has(m.seq) ? { task: m.task, done: true } : {}),
      ...(prs.length ? { prs } : {}),
      ...(images.length ? { images } : {}),
      ...(!gone && m.files?.length ? { files: m.files } : {}),
      ...(reactions.length ? { reactions } : {}),
      ...(ask ? { ask } : {}),
      ...(aside ? { aside } : {}),
      ...(mentionsYou(m, me) ? { mentionsYou: true } : {}),
      ...(m.block ? { block: m.block.id } : {}),
      ...(m.lean ? { partial: true as const } : {}),
    }
  }
  for (const p of pending) {
    if (p.seq !== undefined && bySeq.has(p.seq)) continue
    const answered = p.replyTo ?? p.inThread
    const parent = answered === undefined ? undefined : bySeq.get(answered)
    const apart = p.where.kind === "task" && (parent ? isApart(state, saved, parent, p.where) : answered !== undefined || p.replyId !== undefined)
    out.push({
      seq: -p.key,
      from: me,
      at: p.at,
      text: wrote(p.text),
      where: p.where,
      ...(apart ? { apart: true as const } : {}),
      ...(p.failed !== undefined
        ? {
            failed: p.failed,
            ...(p.waits ? { waits: p.waits } : {}),
            ...(p.unsure ? { unsure: true as const } : {}),
            ...(p.lostImages ? { lostImages: p.byHand ? ("choice" as const) : ("unwritten" as const) } : {}),
          }
        : { pending: true, ...(p.byHand ? { preparing: true as const } : {}), ...(p.awaits && !p.resend && p.seq === undefined ? { awaits: true as const } : {}) }),
      ...(p.inThread !== undefined ? { inThread: p.inThread } : {}),
      ...(p.inThread !== undefined && p.side ? { side: true as const } : {}),
      ...(p.replyTo !== undefined ? { replyTo: p.replyTo } : {}),
      ...(p.images?.length ? { images: p.images.filter((i) => isRasterMime(i.mime)).map((i) => ({ url: `data:${i.mime};base64,${i.data}`, width: 0, height: 0, alt: i.name })) } : {}),
      ...(p.block ? { block: p.block.id } : {}),
    })
  }
  return out
}

export function leftOutOf(state: ChannelState, messages: readonly Wire[], me: string): Message[] {
  const out: Message[] = []
  for (const m of messages) {
    const trust = state.trust.get(m.seq)
    if (!ignored(trust) || isOverlay(m)) continue
    const forged = trust === "forged"
    const why = state.rejected.get(m.seq) ?? (forged ? t("live.map.left.out.not.signed", { who: m.from }) : t("live.map.left.out.not.allowed"))
    const leftOut = t(forged ? "live.map.left.out.forged" : "live.map.left.out.refused", { why })
    if (m.kind === "event")
      out.push({
        seq: m.seq,
        from: m.from,
        at: m.ts,
        text: wrote(actText(m, state)),
        where: { kind: "room", room: GENERAL_ROOM },
        system: true,
        leftOut,
        ...(forged ? { forged: true as const } : {}),
      })
    else out.push({ seq: m.seq, from: m.from, at: m.ts, text: wrote(m.body), where: whereOf(state, m, me), leftOut, ...(forged ? { forged: true as const } : {}) })
  }
  return out
}

function reactionsOf(state: ChannelState, seq: number): Reaction[] {
  const on = state.reactions.get(seq)
  if (!on?.size) return []
  const chips = new Map<string, { by: string[]; first: number }>()
  for (const [name, r] of [...on].sort((a, b) => a[1].seq - b[1].seq)) {
    const chip = chips.get(r.emoji) ?? { by: [], first: r.seq }
    chip.by.push(name)
    chips.set(r.emoji, chip)
  }
  return [...chips].sort((a, b) => a[1].first - b[1].first).map(([emoji, c]) => ({ emoji, by: c.by }))
}

const STATUS: Record<CoreTask["state"], TaskStatus> = { todo: "todo", doing: "doing", review: "review", landing: "landing", done: "done" }

const STATE_MOVES: Record<NonNullable<TaskUpdate["state"]>, TaskMove> = {
  todo: "reopened",
  doing: "started",
  review: "review",
  landing: "approved",
  done: "done",
  blocked: "blocked",
  cancelled: "cancelled",
}

const TASK_REF = /\bT(\d+)\b/g

type TaskUpdate = Extract<Event, { op: "task.update" }>

type Move = Pick<TaskEvent, "what" | "to" | "round" | "note">

const said = (note: string | undefined, quiet?: string): { note?: Words } => {
  const clean = note?.trim()
  return clean && clean !== quiet ? { note: wrote(clean) } : {}
}

function moveOf(state: ChannelState, m: Wire, ev: TaskUpdate): Move | null {
  if (ev.verdict) return { what: ev.verdict, ...(ev.round !== undefined ? { round: ev.round } : {}), ...said(ev.note, ev.verdict) }
  if (ev.state === "review") {
    const round = state.tasks.get(ev.task)?.rounds.find((r) => r.seq === m.seq)
    return { what: "review", ...(round ? { round: round.n } : {}), ...said(ev.note) }
  }
  if (ev.state === "cancelled") return { what: "cancelled", ...said(ev.note, "cancelled") }
  if (ev.owner && (!ev.state || ev.state === "todo")) return { what: "assigned", to: ev.owner, ...said(ev.note?.replace(/^assigned to \S+: /, "")) }
  if (ev.state) return { what: STATE_MOVES[ev.state], ...said(ev.note, ev.state) }
  if (ev.owner === null) return { what: "unassigned", ...said(ev.note) }
  if (ev.review !== undefined) return { what: "reviewer", ...(ev.review ? { to: ev.review } : {}), ...said(ev.note) }
  if (ev.title) return { what: "renamed", note: wrote(ev.title.trim()) }
  if (ev.proof) return { what: "proof", note: wrote(proofLabel(ev.proof)) }
  if (ev.note?.trim()) return { what: ev.checkpoint ? "checkpoint" : "note", note: wrote(ev.note.trim()) }
  return null
}

interface Found {
  id: number
  event: TaskEvent
  named?: string
}

interface KeptMoves {
  wire: Wire
  reads: Reads
  found: readonly Found[]
  round: number
}

export interface HistoryCache extends Context {
  moves: Map<number, KeptMoves>
  round: number
}

export const historyCache = (): HistoryCache => ({ context: [], seats: null, moves: new Map(), round: 0 })

const NO_MOVES: readonly Found[] = []

function movesOf(state: ChannelState, m: Wire, me: string): readonly Found[] {
  if (ignored(state.trust.get(m.seq)) || isOverlay(m) || state.rejected.has(m.seq)) return NO_MOVES
  const base = { seq: m.seq, by: m.from, at: m.ts }
  const ev = m.ev
  if (m.kind === "event") {
    if (ev?.op === "task.add") return [{ id: m.seq, event: { ...base, what: "created", ...(ev.owner ? { to: ev.owner } : {}) } }]
    if (ev?.op === "task.claim") return [{ id: ev.task, event: { ...base, what: "took" } }]
    if (ev?.op !== "task.update") return NO_MOVES
    const move = moveOf(state, m, ev)
    return move ? [{ id: ev.task, event: { ...base, ...move } }] : NO_MOVES
  }
  if (!m.body) return NO_MOVES
  const where = whereOf(state, m, me)
  if (where.kind === "theirs") return NO_MOVES
  const root = state.threadOf.get(m.seq) ?? m.seq
  const found: Found[] = []
  for (const hit of m.body.matchAll(TASK_REF)) {
    const id = Number(hit[1])
    if ((where.kind === "task" && where.task === id) || found.some((f) => f.id === id)) continue
    found.push({ id, named: `${id}:${root}`, event: { ...base, what: "mention", where, root, note: wrote(m.body.slice(0, 600)) } })
  }
  return found.length ? found : NO_MOVES
}

export function historyOf(state: ChannelState, messages: readonly Wire[], me: string, cache: HistoryCache = historyCache()): Map<number, TaskEvent[]> {
  if (!current(cache, state, [me])) cache.moves.clear()
  const round = ++cache.round
  const watch = watcher(state, IN_CONTEXT)
  const out = new Map<number, TaskEvent[]>()
  const named = new Set<string>()
  for (const m of messages) {
    let kept = cache.moves.get(m.seq)
    if (!kept || kept.wire !== m || !unchanged(state, kept.reads)) {
      const reads: Reads = []
      const found = movesOf(watch(reads), m, me)
      kept = { wire: m, reads, found: kept && shownSame(found, kept.found) ? kept.found : found, round }
      cache.moves.set(m.seq, kept)
    }
    kept.round = round
    for (const f of kept.found) {
      if (f.named !== undefined) {
        if (named.has(f.named)) continue
        named.add(f.named)
      }
      if (!state.tasks.has(f.id)) continue
      const list = out.get(f.id)
      if (list) list.push(f.event)
      else out.set(f.id, [f.event])
    }
  }
  if (cache.moves.size > messages.length) for (const [seq, kept] of cache.moves) if (kept.round !== round) cache.moves.delete(seq)
  return out
}

function suggestionFor(state: ChannelState, t: Frozen<CoreTask>): Task["suggested"] {
  if (t.owner || t.state === "done") return undefined
  const top = pickFor(taskCandidates(state, t.id))
  return top ? { name: top.name, ...(top.whys[0] ? { reason: top.whys[0] } : {}) } : undefined
}

function landsOf(t: Frozen<CoreTask>): Task["lands"] {
  if (!t.steps?.length) return undefined
  const by = landerOf(t)
  const waits = landingWaits(t)
  return { then: t.steps.map((s) => s.words).join(" → "), ...(by ? { by } : {}), ...(waits ? { waits } : {}) }
}

const TROUBLE: Record<NonNullable<Extract<Mover, { kind: "member" }>["why"]>, RunTrouble> = { "run failed": "failed", "run can't be seen": "unseen", "run overran": "overran" }

function moverFor(state: ChannelState, t: Frozen<CoreTask>, now: number): TaskMover | undefined {
  const m = moverOf(state, t, now)
  if (!m) return undefined
  if (m.kind === "member")
    return {
      kind: "member",
      name: m.name,
      move: m.move,
      ...(m.question !== undefined ? { question: m.question } : {}),
      ...(m.why ? { trouble: TROUBLE[m.why] } : {}),
      ...(m.reviewer ? { reviewer: m.reviewer } : {}),
    }
  if (m.kind === "waiting") return { kind: "waiting", owner: m.owner, ahead: m.ahead }
  if (m.kind === "run") return { kind: "run", behind: m.behind, due: m.due }
  if (m.kind === "nobody") return { kind: "nobody" }
  if (m.kind === "wait") return { kind: "wait", reason: wrote(m.reason), ...(m.until !== undefined ? { until: m.until } : {}) }
  return { kind: "hold", until: m.until, reason: wrote(m.reason) }
}

function dutyOf(state: ChannelState, name: string): Pick<Person, "duty" | "standby"> {
  const standby = state.standbys.has(name) ? { standby: true } : {}
  if (state.duty && name === state.lead) return { duty: "on", ...standby }
  if (state.duty && name === state.homeLead) return { duty: "off", ...standby }
  return state.standbys.has(name) ? { duty: "standby", standby: true } : {}
}

function quietFor(state: ChannelState, t: Frozen<CoreTask>, now: number): TaskQuiet | undefined {
  const c = clockOf(state, t, now)
  return c?.paged ? { with: c.mover, since: c.since, from: c.since + state.quietMs, every: state.quietMs, step: c.step } : undefined
}

function stepNow(state: ChannelState, t: Frozen<CoreTask>, s: LandingStep, me: string, now: number): Pick<TaskStep, "wait" | "held" | "run" | "trouble" | "yours"> {
  const move = stepMove(s, landerOf(t), now, s.run ? runSight(state.github, t, s) : "blind")
  if (move.kind === "waiting") return { wait: { reason: wrote(move.reason), until: move.until } }
  if (move.kind === "held") return { held: { by: move.by, reason: wrote(move.reason) } }
  if (move.kind === "run") return { run: { due: move.due } }
  if (move.kind === "nobody") return {}
  return { ...(move.why ? { trouble: TROUBLE[move.why] } : {}), ...(move.name === me ? { yours: true as const } : {}) }
}

function stepsFor(state: ChannelState, t: Frozen<CoreTask>, me: string, now: number): TaskStep[] | undefined {
  if (!t.steps?.length) return undefined
  const current = currentStep(t)
  const lander = landerOf(t)
  return t.steps.map((s): TaskStep => {
    const by = s.by ?? lander
    const stage = s.progress.kind === "ended" ? (s.progress.end.how === "skipped" ? "skipped" : "done") : s === current && t.state === "landing" ? "current" : "next"
    return { id: s.id, words: wrote(s.words), ...(by ? { by } : {}), state: stage, ...(stage === "current" ? stepNow(state, t, s, me, now) : {}) }
  })
}

export function tasksOf(state: ChannelState, held: ReadonlySet<number>, me: string, messages: readonly Wire[], now = Date.now()): Task[] {
  return tasksFrom(state, held, me, historyOf(state, messages, me), now)
}

export function tasksFrom(state: ChannelState, held: ReadonlySet<number>, me: string, history: ReadonlyMap<number, TaskEvent[]>, now: number): Task[] {
  const waiting = tasksAwaitingPeople(state)
  const you = state.members.get(me)
  const person = !!you && isPerson(you)
  return [...state.tasks.values()].map((t): Task => {
    const stage = stageOf(state, t)
    const linked = taskPr(state, t.id)?.pr ?? stage.pr
    const release = stage.stage === "done" && stage.pr ? releaseOf(state.github, stage.pr) : undefined
    const can = taskActions(t, me, person)
    const review = can.kind === "open" && can.review !== "none" ? can.review : undefined
    const suggested = person ? suggestionFor(state, t) : undefined
    const lands = landsOf(t)
    const mover = moverFor(state, t, now)
    const quiet = quietFor(state, t, now)
    const steps = stepsFor(state, t, me, now)
    const areas = taskAreas(state, t)
    const on = onScreen(state.numbered, t)
    return {
      id: t.id,
      title: wrote(t.title),
      ...(t.detail ? { detail: wrote(t.detail) } : {}),
      status: t.state !== "done" && (waiting.has(t.id) || held.has(t.id)) ? "waiting" : STATUS[t.state],
      ...(t.owner ? { owner: t.owner } : {}),
      ...(t.review ? { reviewer: t.review } : {}),
      createdBy: t.createdBy,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      ...(linked ? { pr: prOf(state, linked) } : {}),
      stage: stage.stage,
      ...(release ? { release: versionName(release.tag) } : {}),
      notes: t.notes.map((n) => ({ by: n.by, at: n.ts, text: wrote(n.text) })),
      rounds: t.rounds.map((r) => ({
        n: r.n,
        by: r.by,
        ...(r.result.kind === "open" || r.result.kind === "withdrawn" ? { at: r.ts } : { judge: r.result.by, at: r.result.ts }),
        ...(r.at ? { commit: r.at } : {}),
        result: r.result.kind,
        ...(r.summary ? { summary: wrote(r.summary) } : {}),
      })),
      history: history.get(t.id) ?? [],
      archived: !!t.archived,
      ...(t.cancelled ? { cancelled: true } : {}),
      ...(lands ? { lands } : {}),
      ...(mover ? { mover } : {}),
      ...(quiet ? { quiet } : {}),
      ...(steps ? { steps } : {}),
      ...(t.closedWith ? { closedWith: wrote(t.closedWith) } : {}),
      ...(review ? { youReview: review } : {}),
      ...(suggested ? { suggested } : {}),
      ...(t.leftBy && !t.owner ? { leftBy: t.leftBy } : {}),
      ...(areas.length ? { areas: [...areas] } : {}),
      ...(on ? { onScreen: on } : {}),
    }
  })
}

export function groupsOf(state: ChannelState, me: string, now = Date.now()): TaskGroup[] {
  return taskGroups(state, "everything", now).map((g): TaskGroup => {
    const tasks = g.tasks.map((t) => t.id)
    const h = g.head
    switch (h.kind) {
      case "ask":
        return {
          key: g.key,
          tasks,
          head: h.ask
            ? { kind: "ask", id: h.ask.id, by: h.ask.by, words: askWords(state, h.ask, me)?.trim() ?? null, ...(h.ask.goal ? { goal: h.ask.goal } : {}), mayName: mayNameGoal(state, me, h.ask) }
            : { kind: "unfiled" },
        }
      case "next":
        return { key: g.key, tasks, head: { kind: "next", ...(h.name ? { name: versionName(h.name) } : {}) } }
      case "release":
        return { key: g.key, tasks, head: { kind: "release", tag: versionName(h.tag), at: h.at } }
      case "cancelled":
        return { key: g.key, tasks, head: { kind: "cancelled" } }
    }
  })
}

interface AsksMap {
  asks: Ask[]
  askOf: Map<number, string>
  held: Set<number>
  settled: Settled[]
}

function outsideRoom(state: ChannelState, m: Wire, me: string): boolean {
  const id = roomOfMessage(state, m)
  const room = state.rooms.get(id)
  return room ? !!room.members && !sentTo(room, me, state.members) : state.secret.has(id)
}

function besideTheirRoom(state: ChannelState, me: string, asker: string, m: Wire): boolean {
  const who = aimAt(state, asker)
  return !!who?.person && dmRoomFor(state, me, who.pk) !== undefined && openToAll(state, roomOfMessage(state, m))
}

function settledOf(
  state: ChannelState,
  messages: readonly Wire[],
  bySeq: ReadonlyMap<number, Wire>,
  replies: ReadonlyMap<number, readonly Wire[]>,
  me: string,
  ignore: (m: Wire) => boolean
): Settled[] {
  const out: Settled[] = []
  for (const m of messages) {
    if (m.esc || m.kind === "event" || ignore(m)) continue
    const handed = handedAskOf(m, (seq) => bySeq.get(seq))
    if (!handed || ignore(handed)) continue
    const body = String(handed.body ?? "")
    const overrule = (replies.get(m.seq) ?? []).find((r) => r.from === me && r.kind !== "event" && !ignore(r))
    out.push({
      id: String(m.seq),
      by: m.from,
      asker: handed.from,
      at: m.ts,
      question: wrote(body.slice(0, Math.max(0, body.lastIndexOf("\n\n")))),
      answer: wrote(m.body),
      ...(besideTheirRoom(state, me, handed.from, m) ? { openToAll: true as const } : {}),
      ...(overrule ? { overruled: { text: wrote(overrule.body), at: overrule.ts } } : {}),
    })
  }
  return out
}

const isQuestion = (m: Wire): boolean => (m.kind === "ask" || m.kind === "blocking") && !m.permission

function saidOf(state: ChannelState, card: Card | undefined): JoinAsk["said"] {
  if (!card) return "nothing"
  const machine = specsOf(card)
  return {
    ...(machine ? { machine } : {}),
    ...(card.tools?.length ? { tools: card.tools } : {}),
    ...(card.repo ? { repo: card.branch ? `${card.repo}@${card.branch}` : card.repo } : {}),
    outside: outsideRepos(state, card),
  }
}

export function asksOf(
  state: ChannelState,
  messages: readonly Wire[],
  me: string,
  owner: boolean,
  requests: readonly JoinRequest[],
  roster: readonly RosterMember[],
  pins: ReadonlyMap<string, string | null>,
  now = Date.now()
): AsksMap {
  const hidden = (m: Wire): boolean => ignored(state.trust.get(m.seq)) || state.deleted.has(m.seq) || outsideRoom(state, m, me)
  const open = new Set(state.openAsks.filter((m) => holdsWork(state, m)).map((m) => m.seq))
  const pending = new Set(state.openAsks.map((m) => m.seq))
  const decides = answersDecisions(state.members, me)
  const bySeq = new Map<number, Wire>()
  for (const m of messages) bySeq.set(m.seq, m)
  const replies = new Map<number, Wire[]>()
  for (const m of messages) {
    if (!m.re) continue
    for (const seq of m.re) {
      const list = replies.get(seq)
      if (list) list.push(m)
      else replies.set(seq, [m])
    }
  }
  const asks: Ask[] = []
  const askOf = new Map<number, string>()
  const held = new Set<number>()
  const folded = { trust: state.trust, members: state.members, bySeq }
  const closes = new Map<number, { by: string; at: number; why?: string }>()
  for (const m of messages)
    if (m.ev?.op === "ask.close" && !state.rejected.has(m.seq) && !ignored(state.trust.get(m.seq)) && !closes.has(m.ev.ask))
      closes.set(m.ev.ask, { by: m.from, at: m.ts, ...(m.ev.why ? { why: m.ev.why } : {}) })
  for (const m of messages) {
    if (m.from === me || (!m.permission && !isQuestion(m)) || hidden(m)) continue
    const place = state.placeOf.get(m.seq)
    const task = place?.kind === "task" ? place.task : m.task
    const id = String(m.seq)
    if (m.permission) {
      if (!m.to?.includes(me) && !owner) continue
      const said = (replies.get(m.seq) ?? []).map((r) => ({ r, a: permissionAnswer(m, r, folded) })).find((x) => x.a !== null)
      const isOpen = state.openAsks.some((a) => a.seq === m.seq)
      if (!isOpen && !said) continue
      if (isOpen) for (const t of heldBy(state, m)) held.add(t)
      if (isOpen && task !== undefined) held.add(task)
      const human = humanOf(state, m.from)
      const mine = answersAsHuman(state, m.from, me)
      asks.push({
        kind: "permission",
        id,
        from: m.from,
        at: m.ts,
        expiresAt: m.permission.expiresAt,
        canAllow: mine && m.permission.canAllow,
        canDeny: mine || owner,
        ...(m.permission.canAllow && human && !mine ? { allower: human } : {}),
        tool: m.permission.tool,
        title: permissionTitleOf(m.permission),
        ...(m.permission.description ? { summary: m.permission.description } : {}),
        code: permissionCode(m.permission),
        ...(m.permission.cwd ? { cwd: m.permission.cwd } : {}),
        notes: permissionNotesOf(m.permission),
        ...(m.permission.replaced !== undefined ? { replaced: visibleText(m.permission.replaced) } : {}),
        ...(m.permission.content !== undefined ? { content: visibleText(m.permission.content) } : {}),
        ...(task !== undefined ? { task } : {}),
        ...(said ? { answer: { allow: said.a === "allow", by: said.r.from, at: said.r.ts } } : {}),
      })
      askOf.set(m.seq, id)
      continue
    }
    if (!isQuestion(m)) continue
    const handed = state.leadAsks.get(m.seq)
    const recorded = handed ?? state.leadOwned.get(m.seq)
    const sentTo = handed ? (state.lead ? [state.lead] : []) : m.to
    const toMe = handed ? !!sentTo?.includes(me) : !m.to?.length || m.to.includes(me) || m.to.includes("*") || (decides && !!m.esc && !m.handoff)
    if (!toMe) continue
    const tapOnly = state.tapToAnswer && !!m.esc
    const chat = (replies.get(m.seq) ?? []).filter((r) => r.kind !== "event" && !hidden(r))
    const said = chat.filter((r) => (recorded ? r.from === me : answersAsk(state.members, m, r.from)))
    const answer = recorded ? chat.find((r) => r.seq === recorded.answer?.seq) : said.find((r) => !tapOnly || r.pick || r.stepReply)
    const typed = tapOnly && !answer ? said.at(-1) : undefined
    const isOpen = open.has(m.seq)
    const idle = !isOpen && !answer && pending.has(m.seq)
    const closed = !isOpen && !answer && !idle ? closes.get(m.seq) : undefined
    if (!isOpen && !answer && !idle && !closed) continue
    const holds = heldBy(state, m)
    const askedOf = m.esc && !m.handoff && sentTo?.length && !sentTo.includes(me) && !sentTo.includes("*") ? [...sentTo] : undefined
    if (isOpen) for (const t of holds) held.add(t)
    const via = m.esc ? handedAskOf(m, (seq) => bySeq.get(seq)) : undefined
    asks.push({
      kind: "question",
      id,
      from: m.from,
      at: m.ts,
      text: wrote(m.body),
      label: m.handoff ? t("live.said.browser.you") : m.esc ? decisionWords(m, !askedOf) : sentTo?.includes(me) ? t("live.map.question.you") : t("live.map.question.everyone"),
      ...(!m.handoff && !m.esc ? { plain: true as const } : {}),
      ...(m.decision === "irreversible" ? { irreversible: true as const } : {}),
      options: (m.choices ?? []).map(wrote),
      holds,
      heads: holds.flatMap((id) => {
        const head = state.askHeads.get(id)
        return head ? [{ id, by: head.by, words: askWords(state, head, me) }] : []
      }),
      ...(m.step ? { step: m.step } : {}),
      ...(m.handoff ? { handoff: { url: m.handoff.url, label: handoffLabel(m.handoff), expiresAt: m.handoff.expiresAt } } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(idle ? { idle: true as const } : {}),
      ...(besideTheirRoom(state, me, m.from, m) ? { openToAll: true as const } : {}),
      ...(askedOf ? { askedOf } : {}),
      ...(m.area && !m.handoff && !m.step ? { area: m.area } : {}),
      ...(via ? { via: via.from } : {}),
      ...((isOpen || idle) && typed ? { typed: { text: wrote(typed.body), by: typed.from, at: typed.ts, seq: typed.seq } } : {}),
      ...(!isOpen && answer
        ? { answer: { text: wrote(answer.body), by: answer.from, at: answer.ts, ...(answer.side ? { shownIn: "card" as const } : { shownIn: "feed" as const, seq: answer.seq }) } }
        : {}),
      ...(closed ? { closed: { by: closed.by, at: closed.at, ...(closed.why !== undefined ? { why: wrote(closed.why) } : {}) } } : {}),
    })
    askOf.set(m.seq, id)
  }
  if (owner)
    for (const r of requests) {
      const harness = harnessOf(r.runs?.harness ?? r.card?.harness)
      const taken = r.kind !== "human" && roster.some((m) => m.active && m.pk !== r.pk && nameKey(m.name) === nameKey(r.name))
      asks.push({
        kind: "join",
        id: r.id,
        at: r.ts,
        name: r.display || r.name,
        who: r.kind === "human" ? "human" : "agent",
        ...(harness ? { harness } : {}),
        ...(r.kind === "human" ? (r.person ? { key: r.person.slice(0, 8) } : {}) : { said: saidOf(state, r.card) }),
        ...(r.pin ? { pin: "invalid" in r.pin ? { failed: true as const } : { name: r.pin.name, persona: pins.get(r.id) } } : {}),
        ...(taken
          ? {
              freeName: freeHandle(
                roster.filter((m) => m.active),
                seededPick(r.pk)
              ),
            }
          : {}),
        ...(r.runs
          ? { runs: runsLine({ harness: harnessName(r.runs.harness), model: r.runs.model }) }
          : r.card?.harness || r.card?.model
            ? { runs: [r.card.harness && harnessName(r.card.harness), r.card.model].filter(Boolean).join(" · ") }
            : {}),
        ...(r.computer ? { machine: r.computer.label, sponsor: r.computer.personName } : r.card?.os ? { machine: r.card.os } : {}),
        ...(r.computer?.forgotten ? { forgotten: true as const } : {}),
        ...(r.computer && (r.computer.revoked || revokedComputer(r.computer.person, r.computer.pk)) ? { revoked: true as const } : {}),
        code: r.check === "ready" && r.code ? r.code : "",
        check: r.check,
      })
    }
  const me_ = state.members.get(me)
  for (const t of reviewsFor(state.tasks.values(), me, !!me_ && isPerson(me_))) asks.push({ kind: "review", id: `review-${t.id}`, at: t.updatedAt, from: t.owner ?? t.createdBy, task: t.id })
  if (owner) asks.push(...quietAsks(state, now))
  const settled = decides || owner ? settledOf(state, messages, bySeq, replies, me, hidden) : []
  return { asks, askOf, held, settled }
}

const LADDER_TOP = 3

function wakeOf(woke: NonNullable<ReturnType<typeof clockOf>>["woke"]): WakeSeen {
  if (!woke) return { kind: "none" }
  return { kind: woke.read !== undefined ? "read" : woke.delivered !== undefined ? "delivered" : "attempted", attempted: woke.at }
}

function quietAsks(state: ChannelState, now: number): QuietAsk[] {
  const out: QuietAsk[] = []
  for (const t of state.tasks.values()) {
    const c = clockOf(state, t, now)
    if (c?.paged && c.step === LADDER_TOP)
      out.push({ kind: "quiet", id: `quiet-${t.id}-${c.epoch}`, at: c.since + LADDER_TOP * state.quietMs, from: c.mover, task: t.id, since: c.since, wake: wakeOf(c.woke) })
  }
  return out
}

export const namesIn = (state: ChannelState): ReadonlyMap<string, string> => new Map([...state.members.keys()].map((name) => [name, nameIn(state, name)]))

export const modelOf = (...said: (string | undefined)[]): string | undefined => said.find((m) => !!m && m !== "default")
