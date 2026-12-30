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

type Stop = (handle: string) => void

const NONE: readonly Starting[] = []
const rows = store<ReadonlyMap<string, readonly Starting[]>>(new Map())
const undone = new Set<number>()
let lastId = 0

const change = (code: string, next: (list: readonly Starting[]) => readonly Starting[]): void => {
  const was = startingIn(code)
  const now = next(was)
  if (now.length === was.length && now.every((s, i) => s === was[i])) return
  const all = new Map(rows.get())
  if (now.length) all.set(code, now)
  else all.delete(code)
  rows.set(all)
}

export const subscribeStarting = rows.subscribe

export const startingIn = (code: string): readonly Starting[] => rows.get().get(code) ?? NONE

export const isLate = (s: Starting, now: number): boolean => now - s.at >= START_WAIT_MS

export async function spawnIn(code: string, role: string, harness: SpawnHarness, agent: { start: () => Promise<string | null>; stop: Stop }, at: number = Date.now()): Promise<string | null> {
  const id = ++lastId
  change(code, (list) => [...list, { id, role, harness, at }])
  const handle = await agent.start()
  const unwanted = undone.delete(id)
  if (!handle) {
    forgetStarting(code, id)
    return null
  }
  if (unwanted) {
    agent.stop(handle)
    return null
  }
  change(code, (list) => list.map((s) => (s.id === id ? { ...s, handle } : s)))
  return handle
}

export const forgetStarting = (code: string, id: number): void => change(code, (list) => list.filter((s) => s.id !== id))

export function undoStarting(code: string, id: number, stop: Stop): void {
  const row = startingIn(code).find((s) => s.id === id)
  if (!row) return
  if (row.handle) stop(row.handle)
  else undone.add(id)
  forgetStarting(code, id)
}

export const hasJoined = (s: Starting, here: ReadonlySet<string>, known: ReadonlySet<string>, now: number): boolean => !!s.handle && (isLate(s, now) ? known : here).has(s.handle)

export const forgetJoined = (code: string, here: ReadonlySet<string>, known: ReadonlySet<string>, now: number): void => change(code, (list) => list.filter((s) => !hasJoined(s, here, known, now)))

export function keepStartingIn(codes: ReadonlySet<string>): void {
  const all = rows.get()
  const kept = new Map([...all].filter(([code]) => codes.has(code)))
  if (kept.size !== all.size) rows.set(kept)
}
