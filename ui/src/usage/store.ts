import { useEffect, useSyncExternalStore } from "react"

import { whileShown } from "~/live/shown"
import type { Usage } from "~/model"

const FRESH_MS = 5 * 60_000
const AGAIN_MS = 30_000

type Get = () => Promise<Usage | null>

export type SeenUsage = Usage & { checkedAt: number }

let usage: SeenUsage | null = null
let fetchedAt = 0
let loading = false
let generation = 0
const usageSubs = new Set<() => void>()

export function loadUsage(get: Get, force = false): void {
  if (loading || (!force && Date.now() - fetchedAt < FRESH_MS)) return
  loading = true
  fetchedAt = Date.now()
  const mine = generation
  get()
    .then((u) => {
      if (mine !== generation) return
      usage = u && { ...u, checkedAt: Date.now() }
      for (const f of usageSubs) f()
    })
    .catch(() => {
      // Account and the dialog at the limit keep the last numbers, and the next look asks again soon.
      if (mine === generation) fetchedAt = Date.now() - FRESH_MS + AGAIN_MS
    })
    .finally(() => {
      if (mine === generation) loading = false
    })
}

export function clearUsage(): void {
  generation++
  usage = null
  fetchedAt = 0
  loading = false
  for (const f of usageSubs) f()
}

export const usageNow = (): SeenUsage | null => usage

const onUsage = (f: () => void) => {
  usageSubs.add(f)
  return () => usageSubs.delete(f)
}

export function useUsage(get: Get): SeenUsage | null {
  const now = useSyncExternalStore(onUsage, usageNow)
  useEffect(() => {
    const again = () => loadUsage(get)
    again()
    const stop = whileShown(again, AGAIN_MS)
    window.addEventListener("focus", again)
    return () => {
      stop()
      window.removeEventListener("focus", again)
    }
  }, [get])
  return now
}

export type LimitHit = { code: string | null }

let hit: LimitHit | null = null
let hitAt = 0
const hitSubs = new Set<() => void>()
const QUIET_MS = 10 * 60_000

export function showLimit(code: string | null): void {
  if (hit || Date.now() - hitAt < QUIET_MS) return
  hit = { code }
  hitAt = Date.now()
  for (const f of hitSubs) f()
}

export function closeLimit(): void {
  hit = null
  for (const f of hitSubs) f()
}

export const useLimitHit = (): LimitHit | null =>
  useSyncExternalStore(
    (f) => {
      hitSubs.add(f)
      return () => hitSubs.delete(f)
    },
    () => hit
  )
