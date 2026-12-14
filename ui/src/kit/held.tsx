import { useCallback, useEffect, useRef, useState } from "react"

import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"

export interface Held<T> {
  value: T | null
  at: number
  hold: (value: T) => void
  undo: () => void
  flush: () => void
}

export function useHeld<T>(commit: (value: T) => void): Held<T> {
  const [held, setHeld] = useState<{ value: T; at: number } | null>(null)
  const sending = useRef(commit)
  const pending = useRef<T | null>(null)
  useEffect(() => {
    sending.current = commit
  }, [commit])
  useEffect(() => {
    if (!held) return
    const timer = setTimeout(() => {
      pending.current = null
      setHeld(null)
      haptic("levelChange")
      sending.current(held.value)
    }, UNDO_HOLD_MS)
    return () => clearTimeout(timer)
  }, [held])
  useEffect(
    () => () => {
      if (pending.current !== null) sending.current(pending.current)
    },
    []
  )
  const hold = useCallback((value: T) => {
    haptic("generic")
    pending.current = value
    setHeld({ value, at: Date.now() })
  }, [])
  const undo = useCallback(() => {
    haptic("alignment")
    pending.current = null
    setHeld(null)
  }, [])
  const flush = useCallback(() => {
    const now = pending.current
    if (now === null) return
    pending.current = null
    setHeld(null)
    sending.current(now)
  }, [])
  return { value: held?.value ?? null, at: held?.at ?? 0, hold, undo, flush }
}

export function HeldStrip({ text, at, onUndo, undo }: { text: string; at: number; onUndo: () => void; undo: string }) {
  return (
    <div className="held-strip" role="status">
      <span key={at} className="held-strip-fill" style={{ animationDuration: `${UNDO_HOLD_MS}ms` }} aria-hidden="true" />
      <span className="held-strip-text">{text}</span>
      <button type="button" className="held-strip-undo" onClick={onUndo}>
        {undo}
      </button>
    </div>
  )
}
