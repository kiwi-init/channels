import { useEffect, useMemo, useState } from "react"

import { stateIn, type Ends } from "~/agent-state"
import type { Channel, Person } from "~/model"

const STARTING_MS = 60_000

const graceLeft = (joined: number, wall = Date.now()): number => Math.min(STARTING_MS, joined + STARTING_MS - wall)

function graces(): (people: Person[], now: number) => (name: string) => number {
  let seen = new Map<string, { joined: number; until: number }>()
  return (people, now) => {
    seen = new Map(
      people.flatMap((p) => {
        if (p.kind !== "agent") return []
        const was = seen.get(p.name)
        return [[p.name, was?.joined === p.joined ? was : { joined: p.joined, until: now + graceLeft(p.joined) }] as const]
      })
    )
    return (name) => seen.get(name)?.until ?? now
  }
}

function markStarting(people: Person[], ends: Ends, graceOf: ReturnType<typeof graces>, since: number, now = Math.max(since, performance.now())): { people: Person[]; until: number | null } {
  const untilOf = graceOf(people, now)
  let until: number | null = null
  const marked = people.map((p) => {
    const settles = untilOf(p.name)
    if (settles <= now) return p
    const fresh: Person = { ...p, starting: true }
    if (stateIn(ends, fresh).kind !== "starting") return p
    until = Math.min(until ?? settles, settles)
    return fresh
  })
  return { people: until === null ? people : marked, until }
}

export function useStarting(people: Person[], facts: NonNullable<Channel["facts"]>, turns: NonNullable<Channel["turns"]>): Person[] {
  const [graceOf] = useState(graces)
  const [now, setNow] = useState(() => performance.now())
  const { people: marked, until } = useMemo(() => markStarting(people, { facts, turns }, graceOf, now), [people, facts, turns, graceOf, now])
  useEffect(() => {
    if (until === null) return
    const timer = setTimeout(() => setNow(Math.max(until, performance.now())), Math.max(0, until - performance.now()))
    return () => clearTimeout(timer)
  }, [until])
  return marked
}
