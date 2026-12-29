import { useCallback, useEffect, useMemo, useRef } from "react"

import type { Also } from "~/chat/conversation"
import type { Places } from "~/chat/search-box"
import { t } from "~/i18n/i18n"
import { memberOf, type Channel, type Message, type Person, type Where } from "~/model"
import { nickname } from "~/names"
import { coordinatorOf, isLeadChat } from "~/v2/parts"
import { sameWhere, type Go, type Nav } from "~/nav"
import { personGo } from "~/person-go"

type Led = Pick<Channel, "lead" | "people">

export const LEAD_CHAT: Where = { kind: "room", room: "general" }

export function leadDirect(channel: Led | null | undefined): Extract<Where, { kind: "dm" }> | null {
  const lead = channel?.lead ? channel.people.find((p) => p.name === channel.lead) : undefined
  return lead?.kind === "agent" && !lead.you ? { kind: "dm", with: lead.name } : null
}

export function agentAt(channel: Led & Pick<Channel, "former">, where: Where): Person | undefined {
  if (isLeadChat(where)) return leadDirect(channel) ? coordinatorOf(channel) : undefined
  const who = where.kind === "dm" ? memberOf(channel, where.with) : undefined
  return who?.kind === "agent" && !who.you ? who : undefined
}

export function agentAlso(people: readonly Person[], agent: string, asideSeen: number | undefined, generalSeen: number | undefined): Also {
  const humans = new Set(people.filter((p) => p.kind === "human").map((p) => p.name))
  return {
    has: (m) => isLeadChat(m.where) && !m.system && (m.aside === agent || (humans.has(m.from) && !!m.to?.includes(agent))),
    seen: (m) => (m.aside ? asideSeen : generalSeen),
  }
}

export function placeIn(channel: Led | null | undefined, where: Where): Where {
  if (where.kind !== "dm") return where
  const direct = leadDirect(channel)
  return direct && sameWhere(direct, where) ? LEAD_CHAT : where
}

export const chatOf = (channel: Led | null | undefined, m: Pick<Message, "where" | "aside">): Where => (m.aside ? { kind: "dm", with: m.aside } : placeIn(channel, m.where))

const leadName = (channel: Pick<Channel, "lead" | "nicknames">): string => (channel.lead ? nickname(channel, channel.lead) : t("v2.agents.coordinator"))

export const placesIn = (channel: Led & Pick<Channel, "nicknames">): Places => ({
  of: (m) => chatOf(channel, m),
  name: (where) => (isLeadChat(where) ? `@ ${leadName(channel)}` : undefined),
})

export function agentGo(channel: Led & Pick<Channel, "you">, name: string): Go {
  return leadDirect(channel)?.with === name ? { to: "where", where: LEAD_CHAT } : personGo(channel, name)
}

export function useOnePlace(on: boolean, channel: Channel | null, nav: Nav, go: (go: Go) => void): { nav: Nav; go: (go: Go) => void } {
  const here = on && channel?.code === nav.channel ? channel : null
  const latest = useRef(here)
  useEffect(() => {
    latest.current = here
  }, [here])
  const where = placeIn(here, nav.where)
  const moved = where !== nav.where && nav.page === "channel" && nav.tab === "chat"
  useEffect(() => {
    if (moved) go({ to: "where", where: LEAD_CHAT, replace: true })
  }, [moved, go])
  return {
    nav: useMemo(() => (where === nav.where ? nav : { ...nav, where }), [nav, where]),
    go: useCallback((g: Go) => go(g.to === "where" ? { ...g, where: placeIn(latest.current, g.where) } : g), [go]),
  }
}
