import "~/i18n/en/live-view"
import { t } from "~/i18n/i18n"
import type { Channel, Task } from "~/model"

export const startOfDay = (now: number): number => {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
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

const doneAt = (t: Task): number => t.pr?.mergedAt ?? t.updatedAt

export function doneToday(channel: Pick<Channel, "tasks">, now = Date.now()): number {
  const since = startOfDay(now)
  return live(channel).filter((t) => t.status === "done" && doneAt(t) >= since).length
}
