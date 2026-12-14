import { useCallback, useEffect, useRef, useState } from "react"

import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { hold as holdIn, settleHeld, undoHeld, useHeld as useHeldStore } from "~/v2/held"

export interface Held<T> {
  value: T | null
  at: number
  hold: (value: T, label: string) => void
  undo: () => void
  flush: () => void
}

export function useHeld<T>(id: string, commit: (value: T) => void): Held<T> {
  const live = useHeldStore().find((h) => h.id === id)
  const [value, setValue] = useState<T | null>(null)
  const sending = useRef(commit)
  useEffect(() => {
    sending.current = commit
  }, [commit])
  const hold = useCallback(
    (next: T, label: string) => {
      haptic("generic")
      setValue(next)
      holdIn(id, label, () => {
        haptic("levelChange")
        sending.current(next)
      })
    },
    [id]
  )
  const undo = useCallback(() => {
    if (undoHeld(id)) haptic("alignment")
  }, [id])
  const flush = useCallback(() => settleHeld(id), [id])
  return { value: live ? value : null, at: live?.until ?? 0, hold, undo, flush }
}

function HeldFill({ at }: { at: number }) {
  const [left] = useState(() => Math.max(0, Math.min(UNDO_HOLD_MS, at - Date.now())))
  return <span className="held-strip-fill" style={{ animationDuration: `${UNDO_HOLD_MS}ms`, animationDelay: `${left - UNDO_HOLD_MS}ms` }} aria-hidden="true" />
}

export function HeldStrip({ text, at, onUndo, undo }: { text: string; at: number; onUndo: () => void; undo: string }) {
  return (
    <div className="held-strip" role="status">
      <HeldFill key={at} at={at} />
      <span className="held-strip-text">{text}</span>
      <button type="button" className="held-strip-undo" onClick={onUndo}>
        {undo}
      </button>
    </div>
  )
}
