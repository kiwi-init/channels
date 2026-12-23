import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

import { store } from "~/live/value"

export const START_WAIT_MS = 3 * 60_000

export interface Starting {
  id: number
  role: string
  harness: SpawnHarness
  at: number
  handle?: string
}

const NONE: readonly Starting[] = []
const rows = store<ReadonlyMap<string, readonly Starting[]>>(new Map())
let lastId = 0

const change = (code: string, next: (list: readonly Starting[]) => readonly Starting[]): void => {
  const was = startingIn(code)
  const now = next(was)
  if (now.length === was.length && now.every((s, i) => s === was[i])) return
  rows.set(new Map(rows.get()).set(code, now))
}

export const subscribeStarting = rows.subscribe

export const startingIn = (code: string): readonly Starting[] => rows.get().get(code) ?? NONE

export const isLate = (s: Starting, now: number): boolean => now - s.at >= START_WAIT_MS

const stillStarting = (starting: readonly Starting[], joined: ReadonlySet<string>): readonly Starting[] => starting.filter((s) => !(s.handle && joined.has(s.handle)))

export async function spawnIn(
  code: string,
  role: string,
  harness: SpawnHarness,
  agent: { start: () => Promise<string | null>; stop: (handle: string) => void },
  at: number = Date.now()
): Promise<string | null> {
  const id = ++lastId
  change(code, (list) => [...list, { id, role, harness, at }])
  const handle = await agent.start()
  if (!handle) {
    forgetStarting(code, id)
    return null
  }
  if (!startingIn(code).some((s) => s.id === id)) {
    agent.stop(handle)
    return null
  }
  change(code, (list) => list.map((s) => (s.id === id ? { ...s, handle } : s)))
  return handle
}

export const forgetStarting = (code: string, id: number): void => change(code, (list) => list.filter((s) => s.id !== id))

export const forgetJoined = (code: string, joined: ReadonlySet<string>): void => change(code, (list) => stillStarting(list, joined))
