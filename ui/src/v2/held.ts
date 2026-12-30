import { useSyncExternalStore } from "react"
import { UNDO_HOLD_MS } from "~/kit/hold"

export const heldKey = (code: string, ask: string): string => `${code}:${ask}`

export interface Held {
  id: string
  label: string
  until: number
  ms: number
  inPalette?: true
}

interface Entry extends Held {
  run: () => void
  undo: (() => void) | undefined
  timer: ReturnType<typeof setTimeout>
}

let entries: Entry[] = []
let shown: readonly Held[] = []
const listeners = new Set<() => void>()

function emit(): void {
  shown = entries.map(({ id, label, until, ms, inPalette }) => ({ id, label, until, ms, ...(inPalette ? { inPalette } : {}) }))
  for (const l of listeners) l()
}

function take(id: string): Entry | undefined {
  const e = entries.find((x) => x.id === id)
  if (!e) return undefined
  clearTimeout(e.timer)
  entries = entries.filter((x) => x !== e)
  return e
}

function put(held: Omit<Held, "until">, run: () => void, undo?: () => void): void {
  const { id, ms } = held
  const now = Date.now()
  take(id)
  const timer = setTimeout(() => {
    if (take(id)) {
      emit()
      run()
    }
  }, ms)
  entries = [...entries, { ...held, until: now + ms, run, undo, timer }]
  emit()
}

export function hold(id: string, label: string, run: () => void, ms = UNDO_HOLD_MS, undo?: () => void): void {
  put({ id, label, ms }, run, undo)
}

export function holdInPalette(id: string, label: string, run: () => void): void {
  put({ id, label, ms: UNDO_HOLD_MS, inPalette: true }, run)
}

export function undoable(id: string, label: string, revert: () => void, ms = UNDO_HOLD_MS): void {
  hold(id, label, () => {}, ms, revert)
}

export function undoHeld(id: string): Held | null {
  const e = take(id)
  if (!e) return null
  e.undo?.()
  emit()
  return { id: e.id, label: e.label, until: e.until, ms: e.ms }
}

export function settleHeld(id: string): void {
  const e = take(id)
  if (!e) return
  emit()
  e.run()
}

export function flushHeld(): void {
  const due = entries
  entries = []
  for (const e of due) clearTimeout(e.timer)
  emit()
  for (const e of due) e.run()
}

export const heldNow = (): readonly Held[] => shown

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const useHeld = (): readonly Held[] => useSyncExternalStore(subscribe, heldNow, heldNow)

if (typeof window !== "undefined") window.addEventListener("pagehide", flushHeld)
