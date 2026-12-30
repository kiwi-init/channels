import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react"

import "~/i18n/en/settings"
import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { announce } from "~/kit/toasts"
import { heldNow, holdAgain, holdValue, settleHeld, undoHeld, useHeld as useHeldStore } from "~/v2/held"

export interface Held {
  value: string | null
  at: number
  hold: (value: string, label: string) => void
  undo: () => void
  flush: () => void
}

export function useHeld(id: string, commit: (value: string) => void): Held {
  const live = useHeldStore().find((h) => h.id === id)
  const sending = useRef(commit)
  useEffect(() => {
    sending.current = commit
  }, [commit])
  const hold = useCallback(
    (next: string, label: string) => {
      haptic("generic")
      holdValue(id, label, next, () => {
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
  return { value: live?.value ?? null, at: live?.until ?? 0, hold, undo, flush }
}

export function sayHeld(mine: (id: string) => boolean): void {
  for (const { id } of heldNow().filter((h) => mine(h.id))) {
    const held = holdAgain(id)
    if (held)
      announce(held.label, "info", {
        label: t("settings.undo"),
        run: () => {
          if (heldNow().includes(held) && undoHeld(id)) haptic("levelChange")
        },
      })
  }
}

export function useSayHeld(mine: (id: string) => boolean): void {
  const say = useEffectEvent(() => sayHeld(mine))
  useEffect(() => () => say(), [])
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
