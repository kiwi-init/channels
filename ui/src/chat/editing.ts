import { createContext, useSyncExternalStore } from "react"

import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"

export type EditAt = "main" | "panel" | ""

export const EditHere = createContext<EditAt>("")

let editing: string | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((f) => f())
const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f))

export function startEditing(code: string, seq: number, at: EditAt = ""): void {
  editing = `${at}:${code}:${seq}`
  emit()
}

let deleting: string | null = null

type Deleter = (code: string, seq: number) => void

let undoable: Deleter | null = null
let held: { key: string; code: string; seq: number; run: Deleter; timer: ReturnType<typeof setTimeout> } | null = null

export function deleteWithUndo(run: Deleter | null): void {
  undoable = run
}

export function commitHeld(): void {
  const now = held
  if (!now) return
  held = null
  clearTimeout(now.timer)
  now.run(now.code, now.seq)
  emit()
}

export function undoHeld(): void {
  if (!held) return
  clearTimeout(held.timer)
  held = null
  emit()
}

if (typeof window !== "undefined") window.addEventListener("pagehide", commitHeld)

export const useHeldDelete = (code: string, seq: number): boolean => useSyncExternalStore(subscribe, () => held?.key === `${code}:${seq}`)

export function askDelete(code: string, seq: number): void {
  if (undoable) {
    commitHeld()
    haptic("generic")
    held = { key: `${code}:${seq}`, code, seq, run: undoable, timer: setTimeout(commitHeld, UNDO_HOLD_MS) }
    emit()
    return
  }
  deleting = `${code}:${seq}`
  emit()
}

export function stopAskingDelete(): void {
  deleting = null
  emit()
}

export const useAskingDelete = (code: string, seq: number): boolean => useSyncExternalStore(subscribe, () => deleting === `${code}:${seq}`)

export function stopEditing(): void {
  editing = null
  emit()
}

export const useEditing = (code: string, seq: number, at: EditAt = ""): boolean => useSyncExternalStore(subscribe, () => editing === `${at}:${code}:${seq}`)
