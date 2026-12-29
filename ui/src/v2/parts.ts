import type { Channel, ChannelTile, Harness, HomeAgent, HomeChannel, Message, Person, QuestionAsk, Room, Spec, Task, TaskStatus, Where } from "~/model"
import { crewOf, type Crew } from "~/crew"
import { t } from "~/i18n/i18n"
import { openAsks } from "~/needs/open"

const ORDER: Record<TaskStatus, number> = { waiting: 0, doing: 1, review: 2, landing: 3, todo: 4, done: 5 }

export type ThreadState = "needs" | "working" | "review" | "todo" | "done"

export const stateOf = (task: Pick<Task, "status">): ThreadState =>
  task.status === "waiting" ? "needs" : task.status === "doing" ? "working" : task.status === "review" || task.status === "landing" ? "review" : task.status === "todo" ? "todo" : "done"

export interface Threads {
  open: Task[]
  done: Task[]
}

export function threadsOf(channel: Pick<Channel, "tasks">): Threads {
  const live = channel.tasks.filter((t) => !t.archived && !t.cancelled)
  const open = live.filter((t) => t.status !== "done").sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt - a.updatedAt)
  const done = live.filter((t) => t.status === "done").sort((a, b) => b.updatedAt - a.updatedAt)
  return { open, done }
}

export const coordinatorOf = (channel: Pick<Channel, "lead" | "people">): Person | undefined => (channel.lead ? channel.people.find((p) => p.name === channel.lead) : undefined)

export type CoordinatorSeat = { kind: "filled"; who: Person } | { kind: "opening" } | { kind: "empty" }

export function coordinatorSeat(channel: Pick<Channel, "lead" | "people" | "loading" | "rosterPending">): CoordinatorSeat {
  const who = coordinatorOf(channel)
  if (who) return { kind: "filled", who }
  return { kind: channel.loading || channel.rosterPending ? "opening" : "empty" }
}

export const wantsLead = (channel: Pick<Channel, "lead" | "people" | "loading" | "rosterPending" | "youOwn" | "starting">): boolean =>
  !!channel.youOwn && channel.starting === undefined && coordinatorSeat(channel).kind === "empty"

export function openDecisions(channel: Pick<Channel, "asks" | "you">): QuestionAsk[] {
  return openAsks(channel)
    .filter((a): a is QuestionAsk => a.kind === "question" && a.options.length > 0 && !a.step && !a.handoff && a.task === undefined && (!a.askedOf || a.askedOf.includes(channel.you)))
    .sort((a, b) => a.at - b.at)
}

export const optionParts = (option: string, i: number): { letter: string; label: string } => {
  const letter = String.fromCharCode(65 + i)
  const label = option.replace(new RegExp(`^\\s*${letter}\\s*[:.)]\\s*`, "i"), "")
  return { letter, label }
}

export const answerKey = (e: Pick<KeyboardEvent, "code" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "isComposing">, options: number): number | null => {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.isComposing) return null
  const at = /^Key([A-Z])$/.exec(e.code)?.[1]
  const i = at ? at.charCodeAt(0) - 65 : -1
  return i >= 0 && i < options ? i : null
}

export const mainChatKeeps = (channel: Pick<Channel, "lead" | "people">): ((m: Pick<Message, "from" | "system" | "aside">) => boolean) => {
  if (!channel.lead) return () => true
  const agents = new Set(channel.people.filter((p) => p.kind === "agent" && p.name !== channel.lead).map((p) => p.name))
  return (m) => !m.aside || !!m.system || !agents.has(m.from)
}

export const hasChat = (channel: Pick<Channel, "messages" | "partial">): boolean => !!channel.partial || channel.messages.some((m) => !m.system && isMainChat(m.where))

export type LeadState = "working" | "deaf" | "stopped" | "off" | null

export const leadStateOf = (lead: string | null, agents: readonly Pick<HomeAgent, "name" | "state">[]): LeadState => {
  const state = lead ? agents.find((a) => a.name === lead)?.state : undefined
  return state === "working" || state === "deaf" || state === "stopped" ? state : state === "away" ? "off" : null
}

export interface ProjectCard {
  code: string
  title: string
  coordinator: string | null
  lead: LeadState
  needsYou: number
  unread: number
  working: number
  last: number
}

export function projectCards(tiles: readonly ChannelTile[], home: readonly HomeChannel[], open: Pick<Channel, "code" | "lead" | "people" | "nicknames" | "facts" | "turns"> | null): ProjectCard[] {
  const byCode = new Map<string, Crew>(home.map((h) => [h.code, h]))
  if (open) byCode.set(open.code, crewOf(open))
  return tiles
    .filter((tile) => tile.state === "member")
    .map((tile) => {
      const h = byCode.get(tile.code)
      return {
        code: tile.code,
        title: tile.title,
        coordinator: h?.leadName ?? null,
        lead: h ? leadStateOf(h.lead, h.agents) : null,
        needsYou: tile.needsYou,
        unread: tile.unread,
        working: h?.agents.filter((a) => a.state === "working").length ?? 0,
        last: tile.last,
      }
    })
    .sort((a, b) => b.needsYou - a.needsYou || b.last - a.last)
}

export const windowTitle = (parts: readonly (string | null | undefined)[], base: string): string =>
  [...parts.map((p) => p?.replaceAll("`", "").trim()).filter((p): p is string => !!p), base].join(" · ")

export function menuAt(row: { left: number; right: number; top: number; bottom: number }, pointer: { x: number; y: number }): { x: number; y: number } {
  const inside = pointer.x >= row.left && pointer.x <= row.right && pointer.y >= row.top && pointer.y <= row.bottom
  return inside ? pointer : { x: row.left, y: row.bottom + 4 }
}

export function gripKey(key: string, width: number, column: { min: number; max: number; step: number }): number | "fold" | null {
  const clamp = (w: number) => Math.min(column.max, Math.max(column.min, w))
  switch (key) {
    case "ArrowLeft":
      return clamp(width + column.step)
    case "ArrowRight":
      return clamp(width - column.step)
    case "Home":
      return column.min
    case "End":
      return column.max
    case "Enter":
      return "fold"
    default:
      return null
  }
}

export function leadGone(card: Pick<ProjectCard, "lead" | "coordinator">): string | undefined {
  if (!card.coordinator) return undefined
  if (card.lead === "deaf") return t("live.receipts.silent", { names: card.coordinator, count: 1 })
  if (card.lead === "stopped") return t("v2.lead.side.stopped", { name: card.coordinator })
  return card.lead === "off" ? t("v2.lead.side.off", { name: card.coordinator }) : undefined
}

export function sideLabel(card: Pick<ProjectCard, "title" | "needsYou" | "unread" | "working" | "lead" | "coordinator">): string {
  const parts = [card.title]
  const gone = leadGone(card)
  if (card.needsYou > 0) parts.push(t("v2.channel.needs", { count: card.needsYou }))
  else if (card.unread > 0) parts.push(t("v2.side.unread", { count: card.unread }))
  if (card.working > 0) parts.push(t("v2.channel.working", { count: card.working }))
  else if (gone) parts.push(gone)
  return parts.join(", ")
}

export const roomNews = (r: Pick<Room, "mentions" | "muted" | "unread">): number => (r.muted ? r.mentions : r.unread)

export const roomsWithNews = (channel: Pick<Channel, "rooms">): Room[] =>
  channel.rooms.filter((r) => r.id !== "general" && roomNews(r) > 0).sort((a, b) => roomNews(b) - roomNews(a) || a.name.localeCompare(b.name))

export const isMainChat = (where: Where): boolean => where.kind === "room" && where.room === "general"

export interface SpecGroups {
  needs: Spec[]
  working: Spec[]
  next: Spec[]
  resolved: Spec[]
}

const waitsOnYou = (s: Spec): boolean => !!s.canJudge && !s.result && ((s.stage === "draft" && s.ready?.v === s.v) || (!!s.changed && s.ready?.v === s.v) || s.stage === "delivered")

export function specGroupsOf(channel: Pick<Channel, "specs">): SpecGroups {
  const all = [...(channel.specs ?? [])].sort((a, b) => b.at - a.at)
  const needs = all.filter(waitsOnYou)
  const rest = all.filter((s) => !waitsOnYou(s))
  return {
    needs,
    working: rest.filter((s) => s.stage === "working" || s.stage === "draft" || s.stage === "delivered" || (s.stage === "queued" && !!s.planner)),
    next: rest.filter((s) => s.stage === "queued" && !s.planner).sort((a, b) => (a.queue ?? 0) - (b.queue ?? 0)),
    resolved: rest.filter((s) => s.stage === "accepted" || s.stage === "dropped"),
  }
}

export function specHarnesses(channel: Pick<Channel, "people" | "tasks">, spec: Pick<Spec, "tasks" | "planner">): Harness[] {
  const owners = new Set([...channel.tasks.filter((k) => spec.tasks.includes(k.id) && !k.cancelled).flatMap((k) => (k.owner ? [k.owner] : [])), ...(spec.planner ? [spec.planner] : [])])
  const seen = channel.people.filter((p) => owners.has(p.name) && p.harness).map((p) => p.harness!)
  return [...new Set(seen)]
}

export const askedTiles = (tiles: readonly ChannelTile[]): ChannelTile[] => tiles.filter((tile) => tile.state === "waiting")

export function letInStep(asked: string | null, channel: Pick<Channel, "code" | "waiting"> | null): { asked: string | null; joined: boolean } {
  if (channel?.waiting && channel.waiting.state !== "declined") return { asked: channel.code, joined: false }
  return { asked: null, joined: !!channel && asked === channel.code }
}
