import "~/i18n/en/specs"
import { doneWhen, type DoneWhen } from "@kiwi/core/state.ts"

import { t } from "~/i18n/i18n"
import type { Channel, Message, Person, Spec, Task } from "~/model"
import { memberOf } from "~/model"
import { nickname } from "~/names"
import { splitQuote } from "~/specs/quote"
import { wordsPlain, wordsRaw } from "~/words"

export type Tone = "tone-quiet" | "tone-doing" | "tone-review" | "tone-decide" | "tone-live" | "tone-alert"

const ordinal = (n: number): string =>
  n === 1
    ? t("specs.read.next.in.line")
    : t(n % 10 === 2 && n % 100 !== 12 ? "specs.read.nd.in.line" : n % 10 === 3 && n % 100 !== 13 ? "specs.read.rd.in.line" : "specs.read.th.in.line", { place: n })

export function boxesOf(spec: Pick<Spec, "text">): DoneWhen[] {
  return doneWhen(wordsRaw(spec.text))
}

export function tasksOf(channel: Pick<Channel, "tasks">, spec: Pick<Spec, "tasks">): Task[] {
  return spec.tasks.flatMap((id) => channel.tasks.find((t) => t.id === id) ?? [])
}

const live = (t: Task): boolean => t.status !== "done" && !t.archived && !t.cancelled

export function workersOf(channel: Pick<Channel, "tasks">, spec: Pick<Spec, "tasks">): string[] {
  return [...new Set(tasksOf(channel, spec).flatMap((t) => (live(t) && t.owner ? [t.owner] : [])))]
}

export function namesOnce(names: readonly string[]): string {
  const counts = new Map<string, number>()
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1)
  return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ")
}

export function freeCount(channel: Pick<Channel, "free">): number {
  return channel.free?.length ?? 0
}

export interface StageLine {
  word: string
  tone: Tone
  line: string
}

export function stageLine(channel: Channel, spec: Spec): StageLine {
  const asker = nickname(channel, spec.by)
  const tasks = tasksOf(channel, spec)
  const done = tasks.filter((t) => t.status === "done" && !t.cancelled).length
  switch (spec.stage) {
    case "draft":
      if (!spec.ready) return { word: t("specs.read.word.draft"), tone: "tone-quiet", line: t("specs.read.not.ready") }
      return { word: t("specs.read.word.draft"), tone: "tone-quiet", line: spec.canJudge ? t("specs.read.waits.your.approval") : t("specs.read.waits.approval", { who: asker }) }
    case "queued": {
      if (spec.changed) return { word: t("specs.read.word.changed"), tone: "tone-decide", line: t("specs.read.changed.since", { who: nickname(channel, spec.approved?.by ?? spec.by) }) }
      if (spec.planner) return { word: t("specs.read.word.starting"), tone: "tone-doing", line: t("specs.read.planning", { who: nickname(channel, spec.planner) }) }
      const free = freeCount(channel)
      const place = spec.queue ?? 1
      return {
        word: t("specs.read.word.approved"),
        tone: "tone-quiet",
        line: [t("specs.read.starts.when.free"), ordinal(place), free ? t("specs.read.free", { count: free }) : t("specs.read.none.free")].join(" · "),
      }
    }
    case "working": {
      const who = workersOf(channel, spec).map((n) => nickname(channel, n))
      return {
        word: t("specs.read.word.working"),
        tone: "tone-doing",
        line: [who.length ? namesOnce(who) : null, t("specs.read.tasks.done", { done, total: tasks.filter((task) => !task.cancelled).length })].filter(Boolean).join(" · "),
      }
    }
    case "delivered":
      return { word: t("specs.read.word.delivered"), tone: "tone-decide", line: spec.canJudge ? t("specs.read.waits.your.verdict") : t("specs.read.waits.verdict", { who: asker }) }
    case "accepted":
      return {
        word: t("specs.read.word.accepted"),
        tone: "tone-live",
        line: spec.result?.auto ? t("specs.read.closed.by.itself") : t("specs.read.by", { who: nickname(channel, spec.result?.by ?? spec.by) }),
      }
    case "dropped":
      return {
        word: t("specs.read.word.dropped"),
        tone: "tone-quiet",
        line: spec.result?.note ? wordsPlain(spec.result.note, channel.nicknames) : t("specs.read.by", { who: nickname(channel, spec.result?.by ?? spec.by) }),
      }
  }
}

export function needsYou(spec: Spec): boolean {
  return !!spec.canJudge && !spec.result && ((spec.stage === "draft" && !!spec.ready) || spec.stage === "delivered" || (!!spec.changed && !!spec.ready))
}

export interface Comment {
  m: Message
  quote?: string
  re?: number
  excerpt?: string
  text: string
}

type SpecThread = Pick<Spec, "ask" | "comments">

function onSpecThread(channel: Pick<Channel, "specs">, spec: SpecThread): (m: Message) => boolean {
  const mine = new Set(spec.comments)
  const elsewhere = new Set((channel.specs ?? []).filter((s) => s.ask !== spec.ask).flatMap((s) => [s.ask, ...s.comments]))
  return (m) => mine.has(m.seq) || (m.inThread === spec.ask && !elsewhere.has(m.seq))
}

export function commentsOf(channel: Pick<Channel, "messages" | "specs">, spec: SpecThread): Comment[] {
  const on = onSpecThread(channel, spec)
  const shown = channel.messages.filter((m) => on(m) && !m.system && !m.deleted).sort((a, b) => a.seq - b.seq)
  const seqs = new Set(shown.map((m) => m.seq))
  return shown.map((m) => {
    const { quote, text } = splitQuote(wordsRaw(m.text))
    if (m.replyTo !== undefined && seqs.has(m.replyTo)) return { m, re: m.replyTo, ...(quote ? { excerpt: quote } : {}), text }
    return { m, ...(quote ? { quote } : {}), text }
  })
}

export type DiffLine = { kind: "same" | "add" | "del"; text: string }

const untick = (line: string): string => line.replace(/^(\s*[-*+]\s+)\[[xX]\]/, "$1[ ]").trimEnd()

export function lineDiff(before: string, after: string, key: (line: string) => string = untick): DiffLine[] {
  const a = before.split("\n")
  const b = after.split("\n")
  const ka = a.map(key)
  const kb = b.map(key)
  const n = a.length
  const m = b.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i]![j] = ka[i] === kb[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (ka[i] === kb[j]) {
      out.push({ kind: "same", text: b[j]! })
      i++
      j++
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: "del", text: a[i++]! })
    else out.push({ kind: "add", text: b[j++]! })
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! })
  while (j < m) out.push({ kind: "add", text: b[j++]! })
  return out
}

export type Alarm = { kind: "stuck" | "circling" | "red" | "changed"; task?: number; text: string }

const STUCK_MS = 45 * 60_000

export function alarmsOf(channel: Channel, spec: Spec, now = Date.now()): Alarm[] {
  const out: Alarm[] = []
  if (spec.changed) out.push({ kind: "changed", text: t("specs.read.alarm.changed", { who: nickname(channel, spec.approved?.by ?? spec.by) }) })
  if (spec.result) return out
  for (const task of tasksOf(channel, spec)) {
    if (!live(task)) continue
    const id = String(task.id)
    const rejected = task.rounds.filter((r) => r.result === "rejected").length
    if (rejected >= 2) out.push({ kind: "circling", task: task.id, text: t("specs.read.alarm.circling", { task: id, times: rejected }) })
    if (task.pr?.checks === "fail" || (task.pr?.ticks?.failed.length ?? 0) > 0) out.push({ kind: "red", task: task.id, text: t("specs.read.alarm.red", { task: id, pr: String(task.pr?.number) }) })
    if (task.status === "doing" && now - task.updatedAt > STUCK_MS)
      out.push({ kind: "stuck", task: task.id, text: t("specs.read.alarm.stuck", { task: id, minutes: Math.round((now - task.updatedAt) / 60_000) }) })
  }
  return out
}

export function insideOf(channel: Pick<Channel, "messages" | "specs">, spec: Pick<Spec, "ask" | "tasks" | "comments">): Message[] {
  const tasks = new Set(spec.tasks)
  return channel.messages.filter((m) => m.where.kind === "task" && tasks.has(m.where.task)).sort((a, b) => a.at - b.at)
}

export function chatOf(channel: Pick<Channel, "messages" | "specs">, spec: Pick<Spec, "ask" | "tasks" | "comments">): Message[] {
  return [...commentsOf(channel, spec).map((c) => c.m), ...insideOf(channel, spec)].sort((a, b) => a.seq - b.seq)
}

const DONE_HEAD = /^#{1,6}\s+done\b/i
const HEAD = /^#{1,6}\s/
const BOX = /^\s*[-*+]\s+\[([ xX])\]\s+/

export interface Mirror {
  why: string
  out: string[]
  open: string[]
}

const SECTION = /^#{2,6}\s+(.*)$/
const ITEM = /^\s*[-*+]\s+(?!\[[ xX]\])(.*)$/

export function mirrorOf(text: string): Mirror {
  const parts = new Map<string, string[]>()
  let at = ""
  for (const line of text.split("\n")) {
    const head = SECTION.exec(line)
    if (head) {
      at = head[1]!.trim().toLowerCase()
      continue
    }
    if (at) parts.set(at, [...(parts.get(at) ?? []), line])
  }
  const find = (re: RegExp): string[] => [...parts].find(([k]) => re.test(k))?.[1] ?? []
  const items = (lines: string[]): string[] => lines.flatMap((l) => (ITEM.exec(l)?.[1]?.trim() ? [ITEM.exec(l)![1]!.trim()] : []))
  return {
    why: find(/^why\b/)
      .filter((l) => l.trim() && !ITEM.test(l))
      .join(" ")
      .trim(),
    out: items(find(/^(out|not)\b/)),
    open: items(find(/^open\b|question/)),
  }
}

export function withoutBoxes(text: string): string {
  const lines = text.split("\n")
  const headed = lines.some((l) => DONE_HEAD.test(l))
  let under = false
  return lines
    .filter((l) => {
      if (HEAD.test(l)) under = DONE_HEAD.test(l)
      return headed ? !under : !BOX.test(l)
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

export function faceOf(channel: Channel, name: string): Person | undefined {
  return memberOf(channel, name)
}

export const SPEC_TEMPLATE = (title: string): string => [`# ${title}`, "", "## Why", "", "## Done when", "- [ ] ", "", "## In", "- ", "", "## Out", "- ", "", "## Open questions", "- "].join("\n")

export type Run = { kind: "text" | "code" | "bold"; text: string }

export function inlineRuns(text: string): Run[] {
  const out: Run[] = []
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g
  let at = 0
  for (const m of text.matchAll(re)) {
    if (m.index! > at) out.push({ kind: "text", text: text.slice(at, m.index) })
    out.push(m[1] !== undefined ? { kind: "code", text: m[1] } : { kind: "bold", text: m[2]! })
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push({ kind: "text", text: text.slice(at) })
  return out
}
