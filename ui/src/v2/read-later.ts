import { useSyncExternalStore } from "react"
import { flushWrites } from "@kiwi/channel/write-behind.ts"
import { UNDO_HOLD_MS } from "~/kit/hold"

const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void }>()
let now: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()

function emit(): void {
  now = new Set(pending.keys())
  for (const l of listeners) l()
}

function take(code: string): (() => void) | undefined {
  const p = pending.get(code)
  if (!p) return undefined
  clearTimeout(p.timer)
  pending.delete(code)
  return p.run
}

export function readLater(reads: readonly { code: string; run: () => void }[], ms = UNDO_HOLD_MS): () => void {
  for (const { code, run } of reads) {
    take(code)
    const timer = setTimeout(() => {
      if (take(code)) {
        emit()
        run()
      }
    }, ms)
    pending.set(code, { timer, run })
  }
  emit()
  return () => {
    for (const { code } of reads) take(code)
    emit()
  }
}

export function flushReads(): void {
  const due = [...pending.keys()].map(take)
  emit()
  for (const run of due) run?.()
}

export const readingNow = (): ReadonlySet<string> => now

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const useReading = (): ReadonlySet<string> => useSyncExternalStore(subscribe, readingNow, readingNow)

if (typeof window !== "undefined")
  window.addEventListener("pagehide", () => {
    flushReads()
    flushWrites()
  })
