import "~/i18n/en/shell-view"

import { t } from "~/i18n/i18n"
import type { Channel } from "~/model"
import { between, nickname } from "~/names"
import type { Nav } from "~/nav"

const VIEW_NAMES = {
  specs: "shell.channel.specs",
  agents: "shell.channel.agents",
  github: "shell.channel.github",
  needs: "shell.channel.needs.you",
} as const

export function placeName(channel: Channel, nav: Nav): string {
  if (nav.tab !== "chat") return t(VIEW_NAMES[nav.tab])
  const where = nav.where
  if (where.kind === "room") return `# ${channel.rooms.find((r) => r.id === where.room)?.name ?? "general"}`
  if (where.kind === "dm") return `@ ${nickname(channel, where.with)}`
  return where.kind === "theirs" ? between(channel, where.between) : `T${where.task}`
}

export type View = { kind: "specs" } | { kind: "spec"; ask: number } | { kind: "agents" } | { kind: "github" } | { kind: "needs" }

export function viewOf(nav: Nav): View | null {
  if (nav.tab === "chat") return null
  if (nav.tab === "specs") return nav.spec == null ? { kind: "specs" } : { kind: "spec", ask: nav.spec }
  return { kind: nav.tab }
}
