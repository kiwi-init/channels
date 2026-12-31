import { useCallback, useEffect, useMemo, useRef } from "react"

import type { Channel, Where } from "~/model"
import { sameWhere, type Go, type Nav } from "~/nav"

export type Led = Pick<Channel, "lead" | "people">

export const LEAD_CHAT: Where = { kind: "room", room: "general" }

export function leadDirect(channel: Led | null | undefined): Extract<Where, { kind: "dm" }> | null {
  const lead = channel?.lead ? channel.people.find((p) => p.name === channel.lead) : undefined
  return lead?.kind === "agent" && !lead.you ? { kind: "dm", with: lead.name } : null
}

export function placeIn(channel: Led | null | undefined, where: Where): Where {
  if (where.kind !== "dm") return where
  const direct = leadDirect(channel)
  return direct && sameWhere(direct, where) ? LEAD_CHAT : where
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
