import "~/i18n/en/live-view"
import { liveOf } from "~/doing"
import { agents, startOfDay } from "~/header-line"
import { t } from "~/i18n/i18n"
import type { Channel, Message, Person, PullRequest, Task } from "~/model"
import { shown } from "~/names"
import { wordsPlain } from "~/words"
import { cutText } from "~/kit/cut-text"

const WORKING_SHOWN = 5
const DONE_SHOWN = 3
const RECENT = 3
const CLIP = 90

function clip(text: string): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length <= CLIP ? line : `${cutText(line, CLIP - 1).trimEnd()}…`
}

const live = (channel: Pick<Channel, "tasks">): Task[] => channel.tasks.filter((t) => !t.archived && !t.cancelled)

export function stageWords(task: Task): { text: string; red: boolean } {
  const pr = task.pr ? `PR #${task.pr.number}` : null
  const ticks = task.pr?.ticks
  const at = (words: string): string => (pr ? `${pr} · ${words}` : words)
  switch (task.stage) {
    case "red": {
      const failed = ticks?.failed ?? []
      return {
        text: at(failed.length === 1 ? t("now.check.failed", { check: failed[0]! }) : failed.length ? t("now.checks.failed.count", { count: failed.length }) : t("now.checks.failed")),
        red: true,
      }
    }
    case "proving":
      return { text: at(ticks?.running ? t("now.checks.running") : ticks ? t("now.checks.passed") : t("now.checks.none")), red: false }
    case "yours":
      return { text: at(t("now.review.owed")), red: false }
    case "done":
      if (task.release) return { text: at(t("now.shipped.in", { release: task.release })), red: false }
      return { text: pr && task.pr?.state === "merged" ? t("now.pr.merged", { pr }) : t("now.done"), red: false }
    default:
      return { text: pr ?? "", red: false }
  }
}

const isWorking = (t: Task): boolean => t.status === "doing" || t.status === "review" || t.status === "waiting" || (t.status === "todo" && t.pr?.state === "open")

const doneAt = (t: Task): number => t.pr?.mergedAt ?? t.updatedAt

export interface Now {
  next: string | null
  working: Task[]
  more: number
  done: Task[]
  doneCount: number
}

export function nowOf(channel: Pick<Channel, "tasks" | "next">, now = Date.now()): Now {
  const tasks = live(channel)
  const working = tasks.filter(isWorking).sort((a, b) => b.updatedAt - a.updatedAt)
  const since = startOfDay(now)
  const done = tasks.filter((t) => t.status === "done" && doneAt(t) >= since).sort((a, b) => doneAt(b) - doneAt(a))
  return {
    next: channel.next ?? null,
    working: working.slice(0, WORKING_SHOWN),
    more: Math.max(0, working.length - WORKING_SHOWN),
    done: done.slice(0, DONE_SHOWN),
    doneCount: done.length,
  }
}

interface Recent {
  seq: number
  at: number
  text: string
}

export interface Lane {
  person: Person
  current: Task[]
  next: Task[]
  watching: (PullRequest & { task: number })[]
  recent: Recent[]
}

function recentOf(messages: readonly Message[], p: Person, nicknames: ReadonlyMap<string, string>): Recent[] {
  const who = `${shown(p)} `
  const out: Recent[] = []
  for (let i = messages.length - 1; i >= 0 && out.length < RECENT; i--) {
    const m = messages[i]!
    if (m.from !== p.name || m.task === undefined || !(m.system || m.done) || m.pending || m.failed) continue
    const said = wordsPlain(m.text, nicknames)
    const text = m.system && said.startsWith(who) ? said.slice(who.length) : said
    out.push({ seq: m.seq, at: m.at, text: clip(text) })
  }
  return out
}

export function laneOf(channel: Channel, p: Person): Lane {
  const byId = new Map(live(channel).map((t) => [t.id, t]))
  const pick = (ids: readonly number[]): Task[] => ids.flatMap((id) => byId.get(id) ?? [])
  const current = pick([...(p.load?.doing ?? []), ...(p.load?.waiting ?? [])])
  const mine = new Set(current.map((t) => t.id))
  const watching =
    p.name === channel.lead ? [...byId.values()].flatMap((t) => (!mine.has(t.id) && (t.status === "review" || t.status === "doing") && t.pr?.state === "open" ? [{ ...t.pr, task: t.id }] : [])) : []
  return { person: p, current, next: pick(p.load?.queued ?? []), watching, recent: recentOf(channel.messages, p, channel.nicknames) }
}

const rank = (channel: Channel, p: Person): number => (p.name === channel.lead ? 0 : liveOf(p)?.busy ? 1 : p.presence === "online" ? 2 : 3)

export function lanesOf(channel: Channel): Lane[] {
  return agents(channel)
    .sort((a, b) => rank(channel, a) - rank(channel, b))
    .map((p) => laneOf(channel, p))
}
