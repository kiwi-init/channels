import "~/i18n/en/live-view"
import "~/i18n/en/shell-view"
import { unarmedAlert } from "@kiwi/core/protocol.ts"

import { endedWhy } from "~/agent-state"
import { liveOf, restOf } from "~/doing"
import { t } from "~/i18n/i18n"
import { STATUS_WORDS } from "~/kit/bits"
import { ago } from "~/kit/time"
import type { Channel, Person } from "~/model"

export function statusOf(p: Person, channel: Channel, now = Date.now()): string {
  const unarmed = p.kind === "agent" ? unarmedAlert(p.unarmed, now) : null
  if (unarmed) return t("shell.sidebar.unarmed", { why: unarmed })
  if (p.kind === "agent" && p.deaf && endedWhy(channel, p.name, p.joined) === null) return t("doing.deaf")
  const live = liveOf(p)
  if (live) return live.text
  const task = taskOf(p, channel)
  if (task) return `T${task.id} ${STATUS_WORDS[task.status]}`
  if (p.presence === "offline") return t("shell.sidebar.offline.ago", { ago: ago(p.lastSeen) })
  if (p.kind === "human") return p.presence === "away" ? t("shell.sidebar.away") : t("shell.sidebar.online")
  return restOf(p)
}

const taskOf = (p: Person, channel: Channel) => (p.load?.doing[0] !== undefined ? channel.tasks.find((t) => t.id === p.load?.doing[0]) : undefined)
