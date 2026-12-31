import "~/i18n/en/live-view"
import { liveOf } from "~/doing"
import { t } from "~/i18n/i18n"
import type { Channel, Person } from "~/model"

export const startOfDay = (now: number): number => {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export const agents = (channel: Channel): Person[] => channel.people.filter((p) => p.kind === "agent" && !p.left)

export function headerLine(channel: Channel, needs: number, now = Date.now()): string[] {
  const working = agents(channel).filter((p) => liveOf(p)?.busy).length
  const merged = (channel.mergedAt ?? []).filter((at) => at >= startOfDay(now)).length
  return [working ? t("now.working", { count: working }) : null, merged ? t("now.merged.today", { count: merged }) : null, needs ? t("now.need.you", { count: needs }) : null].filter(
    (x): x is string => !!x
  )
}
