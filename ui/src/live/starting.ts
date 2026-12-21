import { useEffect, useMemo, useState } from "react"

import { stateIn, type Ends } from "~/agent-state"
import type { Channel, Person } from "~/model"

const STARTING_MS = 60_000

function markStarting(people: Person[], ends: Ends, since: number, now = Math.max(since, Date.now())): { people: Person[]; until: number | null } {
  let until: number | null = null
  const marked = people.map((p) => {
    const settles = p.joined + STARTING_MS
    if (p.kind !== "agent" || settles <= now) return p
    const fresh: Person = { ...p, starting: true }
    if (stateIn(ends, fresh, now).kind !== "starting") return p
    until = Math.min(until ?? settles, settles)
    return fresh
  })
  return { people: until === null ? people : marked, until }
}

export function useStarting(people: Person[], facts: NonNullable<Channel["facts"]>, turns: NonNullable<Channel["turns"]>): Person[] {
  const [now, setNow] = useState(() => Date.now())
  const { people: marked, until } = useMemo(() => markStarting(people, { facts, turns }, now), [people, facts, turns, now])
  useEffect(() => {
    if (until === null) return
    const timer = setTimeout(() => setNow(Math.max(until, Date.now())), Math.max(0, until - Date.now()))
    return () => clearTimeout(timer)
  }, [until])
  return marked
}
