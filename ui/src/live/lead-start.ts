import { useEffect, useSyncExternalStore } from "react"

import { store } from "~/live/value"

const KEY = "kiwi:v2:lead-starts"
const KEEP = 5

export interface LeadStart {
  id: string
  at: number
  nonce?: string
  cancelled?: true
}

type Starts = ReadonlyMap<string, readonly LeadStart[]>

const one = (s: unknown): LeadStart | null => {
  const x = s as Partial<LeadStart> | null
  if (typeof x?.id !== "string" || typeof x.at !== "number") return null
  return { id: x.id, at: x.at, ...(typeof x.nonce === "string" ? { nonce: x.nonce } : {}), ...(x.cancelled === true ? { cancelled: true as const } : {}) }
}

let held: Starts | null = null

export function load(): Starts {
  if (held) return held
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>
    return new Map(
      Object.entries(raw).flatMap(([code, list]) => {
        const kept = Array.isArray(list) ? list.flatMap((s) => one(s) ?? []) : []
        return kept.length ? [[code, kept] as const] : []
      })
    )
  } catch {
    // Storage off or unreadable: this window only knows the starts it makes.
    return leadStarts.get()
  }
}

export const leadStarts = store<Starts>(new Map())
leadStarts.set(load())

if (typeof window !== "undefined") window.addEventListener("storage", (e) => e.key === KEY && leadStarts.set(load()))

export function change(code: string, edit: (list: readonly LeadStart[]) => readonly LeadStart[]): void {
  const next = new Map(load())
  const list = edit(next.get(code) ?? [])
  if (list.length) next.set(code, list.slice(-KEEP))
  else next.delete(code)
  leadStarts.set(next)
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(next)))
    held = null
  } catch {
    // Storage off or full: this window keeps its own copy, so the next change doesn't read the stale one back.
    held = next
  }
}

export function noteStart(code: string, id: string, at = Date.now()): void {
  change(code, (list) => [...list.map((s) => ({ ...s, cancelled: true as const })), { id, at }])
}

export function cancelStarts(code: string): void {
  change(code, (list) => list.map((s) => ({ ...s, cancelled: true as const })))
}

export const pendingSince = (starts: readonly LeadStart[] | undefined): number | undefined => starts?.filter((s) => !s.cancelled).at(-1)?.at

export function usePendingStart(code: string, lead: string | null, rosterIn: boolean): number | undefined {
  const since = pendingSince(useSyncExternalStore(leadStarts.subscribe, leadStarts.get).get(code))
  const over = rosterIn && lead !== null && since !== undefined
  useEffect(() => {
    if (over) cancelStarts(code)
  }, [over, code])
  return lead === null ? since : undefined
}
