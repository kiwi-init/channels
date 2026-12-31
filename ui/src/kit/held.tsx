import "~/i18n/en/v2"
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react"

import "~/i18n/en/settings"
import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { announce } from "~/kit/toasts"
import { type Held as Change, heldNow, holdAgain, holdValue, settleHeld, undoHeld, useHeld as useHeldStore, whenOver } from "~/v2/held"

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

type Whose = { mine: (id: string) => boolean; where: string | undefined }

const said = new WeakSet<Change>()
const sheets = new Set<Whose>()

function say(changes: readonly Change[], where: (id: string) => string | undefined): void {
  for (const { id } of changes) {
    const held = holdAgain(id)
    if (!held) continue
    said.add(held)
    const label = held.inPalette ? t("v2.palette.held", { answer: held.label }) : held.label
    const place = where(id)
    const text = place ? `${place} · ${label}` : label
    announce(text, "info", {
      label: t("settings.undo"),
      lasts: { key: id, until: (over) => whenOver(held, over) },
      run: () => {
        if (heldNow().includes(held) && undoHeld(id)) haptic("levelChange")
        else announce(t("v2.held.too.late", { what: text }), "error")
      },
    })
  }
}

const unsaid = (): readonly Change[] => heldNow().filter((h) => !said.has(h))

export function sayHeld(mine: (id: string) => boolean, where?: string): void {
  say(
    unsaid().filter((h) => mine(h.id)),
    () => where
  )
}

export function sayLost(): void {
  say(unsaid(), (id) => [...sheets].find((s) => s.mine(id))?.where)
}

export function settleUnsaid(id: string): void {
  if (unsaid().some((h) => h.id === id)) settleHeld(id)
}

export function useSayHeld(mine: (id: string) => boolean, where?: string): void {
  useEffect(() => {
    const sheet = { mine, where }
    sheets.add(sheet)
    return () => void sheets.delete(sheet)
  }, [mine, where])
  const leave = useEffectEvent(() => sayHeld(mine, where))
  useEffect(() => () => leave(), [])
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
