import "~/i18n/en/github-later"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import type { Check, PullRequest } from "~/model"

export function ciOf(pr: PullRequest): "fail" | "running" | "ready" | "none" {
  const ticks = pr.ticks
  if (ticks?.failed.length || pr.checks === "fail") return "fail"
  if (ticks?.running || pr.checks === "running") return "running"
  if ((ticks && ticks.passed > 0) || pr.checks === "pass") return "ready"
  return "none"
}

export function matches(item: { title: string; number: number; repo: string; by?: string; branch?: string }, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = [item.title, `#${item.number}`, item.repo, item.by ?? "", item.branch ?? ""].join("\n").toLowerCase()
  return words.every((w) => hay.includes(w))
}

export function checksSummary(list: readonly Check[]): string {
  const n = (s: Check["state"]) => list.filter((c) => c.state === s).length
  const counts: [number, Key][] = [
    [n("fail"), "github.groups.summary.failed"],
    [n("running") + n("waiting"), "github.groups.summary.running"],
    [n("pass"), "github.groups.summary.passed"],
    [n("skipped"), "github.groups.summary.skipped"],
  ]
  return counts.flatMap(([count, key]) => (count ? [t(key, { count })] : [])).join(" · ")
}
