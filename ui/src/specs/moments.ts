import "~/i18n/en/specs"
import type { Turn } from "@kiwi/core/turns.ts"

import { t } from "~/i18n/i18n"
import type { Channel, Message, Spec, Task } from "~/model"
import { storyOf, tasksOf, type Tone } from "~/specs/read"
import { wordsPlain } from "~/words"

export type MomentKind = "spec" | "move" | "said" | "turn" | "commit"

export interface Moment {
  key: string
  at: number
  who: string
  kind: MomentKind
  text: string
  tone?: Tone
  task?: number
  seq?: number
  commit?: string
  harness?: string
  model?: string
}

const SAID_MAX = 160
const NOT_WORK = new Set<Task["history"][number]["what"]>(["created", "note", "mention", "renamed", "cancelled", "reviewer"])
const CLOSED = new Set<Task["history"][number]["what"]>(["done", "cancelled"])

interface Stint {
  from: number
  until: number
  task: number
}

function stintsOf(tasks: readonly Task[], end: number): Map<string, Stint[]> {
  const out = new Map<string, Stint[]>()
  for (const task of tasks) {
    const closed = task.status === "done" || task.cancelled ? task.history.filter((h) => CLOSED.has(h.what)).at(-1)?.at : undefined
    const until = Math.min(closed ?? Number.POSITIVE_INFINITY, end)
    const first = new Map<string, number>()
    for (const h of task.history) {
      if (NOT_WORK.has(h.what)) continue
      const who = h.what === "assigned" && h.to ? h.to : h.by
      if (!first.has(who)) first.set(who, h.at)
    }
    for (const [who, from] of first) out.set(who, [...(out.get(who) ?? []), { from, until, task: task.id }])
  }
  return out
}

function said(m: Message, channel: Channel): string {
  const line = wordsPlain(m.text, channel.nicknames).trim().split("\n")[0] ?? ""
  return line.length > SAID_MAX ? `${line.slice(0, SAID_MAX - 1)}…` : line
}

function turnText(turn: Turn): string {
  if (turn.ok === false) return t("specs.timeline.turn.failed")
  if (!turn.commit) return t("specs.timeline.turn")
  const commit = turn.commit.slice(0, 7)
  return turn.branch ? t("specs.timeline.commit.on", { commit, branch: turn.branch }) : t("specs.timeline.commit", { commit })
}

export function momentsOf(channel: Channel, spec: Spec): Moment[] {
  const tasks = tasksOf(channel, spec)
  const ids = new Set(spec.tasks)
  const out: Moment[] = storyOf(channel, spec).map((s, i) => ({
    key: `s${i}`,
    at: s.at,
    who: s.who,
    kind: s.task === undefined ? "spec" : "move",
    text: s.text,
    ...(s.tone ? { tone: s.tone } : {}),
    ...(s.task !== undefined ? { task: s.task } : {}),
  }))
  for (const m of channel.messages) {
    if (m.system || m.deleted || m.pending || m.failed !== undefined) continue
    const onTask = m.where.kind === "task" && ids.has(m.where.task)
    const inRoom = !!spec.room && m.where.kind === "room" && m.where.room === spec.room
    if (!onTask && !inRoom) continue
    const text = said(m, channel)
    if (!text) continue
    out.push({ key: `m${m.seq}`, at: m.at, who: m.from, kind: "said", text, seq: m.seq, ...(m.where.kind === "task" ? { task: m.where.task } : {}) })
  }
  const stints = stintsOf(tasks, spec.result?.at ?? Number.POSITIVE_INFINITY)
  for (const turn of channel.turns ?? []) {
    const stint = stints.get(turn.seat)?.find((s) => turn.at >= s.from && turn.at <= s.until)
    if (!stint) continue
    out.push({
      key: `t${turn.seq}`,
      at: turn.at,
      who: turn.seat,
      kind: turn.commit && turn.ok !== false ? "commit" : "turn",
      text: turnText(turn),
      seq: turn.seq,
      task: stint.task,
      ...(turn.ok === false ? { tone: "tone-alert" as const } : {}),
      ...(turn.commit ? { commit: turn.commit } : {}),
      ...(turn.harness ? { harness: turn.harness } : {}),
      ...(turn.model ? { model: turn.model } : {}),
    })
  }
  return out.sort((a, b) => a.at - b.at)
}

const PAGE = 10

export function stepFor(key: string, at: number, count: number): number | null {
  const last = Math.max(0, count - 1)
  const to =
    key === "ArrowRight" || key === "ArrowDown"
      ? at + 1
      : key === "ArrowLeft" || key === "ArrowUp"
        ? at - 1
        : key === "PageDown"
          ? at + PAGE
          : key === "PageUp"
            ? at - PAGE
            : key === "Home"
              ? 0
              : key === "End"
                ? last
                : null
  return to === null ? null : Math.min(last, Math.max(0, to))
}

export function indexAt(fraction: number, count: number): number {
  if (count <= 1) return 0
  return Math.round(Math.min(1, Math.max(0, fraction)) * (count - 1))
}
