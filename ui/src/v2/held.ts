import { useSyncExternalStore } from "react"
import { UNDO_HOLD_MS } from "~/kit/hold"

export const heldKey = (code: string, ask: string): string => `${code}:${ask}`

export interface Held {
  id: string
  label: string
  until: number
  ms: number
  value?: string
  inPalette?: true
}

interface Entry {
  held: Held
  run: () => void
  undo: (() => void) | undefined
  timer: ReturnType<typeof setTimeout>
}

let entries: Entry[] = []
let shown: readonly Held[] = []
const listeners = new Set<() => void>()

function emit(): void {
  shown = entries.map((e) => e.held)
  for (const l of listeners) l()
}

function take(id: string): Entry | undefined {
  const e = entries.find((x) => x.held.id === id)
  if (!e) return undefined
  clearTimeout(e.timer)
  entries = entries.filter((x) => x !== e)
  return e
}

function put(change: Omit<Held, "until">, run: () => void, undo?: () => void): Held {
  const { id, ms } = change
  take(id)
  const held = { ...change, until: Date.now() + ms }
  const timer = setTimeout(() => {
    if (take(id)) {
      emit()
      run()
    }
  }, ms)
  entries = [...entries, { held, run, undo, timer }]
  emit()
  return held
}

export function hold(id: string, label: string, run: () => void, ms = UNDO_HOLD_MS, undo?: () => void): void {
  put({ id, label, ms }, run, undo)
}

export function holdInPalette(id: string, label: string, run: () => void): void {
  put({ id, label, ms: UNDO_HOLD_MS, inPalette: true }, run)
}

export function holdValue(id: string, label: string, value: string, run: () => void): void {
  put({ id, label, ms: UNDO_HOLD_MS, value }, run)
}

export function undoable(id: string, label: string, revert: () => void, ms = UNDO_HOLD_MS): void {
  hold(id, label, () => {}, ms, revert)
}

export function undoHeld(id: string): Held | null {
  const e = take(id)
  if (!e) return null
  e.undo?.()
  emit()
  return e.held
}

export function holdAgain(id: string): Held | null {
  const e = take(id)
  return e ? put(e.held, e.run, e.undo) : null
}

export function settleHeld(id: string): void {
  const e = take(id)
  if (!e) return
  emit()
  e.run()
}

export function whenOver(held: Held, done: () => void): () => void {
  return subscribe(() => {
    if (!shown.includes(held)) done()
  })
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
