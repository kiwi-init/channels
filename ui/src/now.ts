import "~/i18n/en/live-view"
import { startOfDay } from "~/header-line"
import { t } from "~/i18n/i18n"
import type { Channel, Task } from "~/model"

const WORKING_SHOWN = 5
const DONE_SHOWN = 3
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
