import { useEffect, useState } from "react"

import { tickDoneWhen } from "@kiwi/core/state.ts"

import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import type { Spec } from "~/model"
import { hold, undoHeld, useHeld, type Held } from "~/v2/held"
import { wordsRaw } from "~/words"

export type SpecHoldKind = "approve" | "accept" | "back" | "cancel" | "delete"

export interface SpecHoldMeta {
  kind: SpecHoldKind
  code: string
  ask: number
  label: string
  note?: string
  batch?: number
}

export interface SpecHold {
  held: Held
  meta: SpecHoldMeta
}

export interface SpecBoxesMeta {
  code: string
  ask: number
  baseText: string
  text: string
}

export interface SpecSaveMeta {
  code: string
  ask: number
  text: string
}

export const specHoldId = (code: string, ask: number): string => `spec:${code}:${ask}`
export const specBoxesId = (code: string, ask: number): string => `spec-boxes:${code}:${ask}`
export const specSaveId = (code: string, ask: number): string => `spec-save:${code}:${ask}`

const decisions = new Map<string, SpecHoldMeta>()
const boxesMap = new Map<string, SpecBoxesMeta>()
const savesMap = new Map<string, SpecSaveMeta>()
const backNotes = new Map<string, string>()

let nextBatch = 1
let wantNewSpec = false
const newSpecListeners = new Set<() => void>()

export function requestNewSpec(): void {
  wantNewSpec = true
  for (const l of newSpecListeners) l()
}

export function consumeNewSpec(): boolean {
  if (!wantNewSpec) return false
  wantNewSpec = false
  return true
}

export function useNewSpecRequest(onOpen: () => void): void {
  useEffect(() => {
    if (consumeNewSpec()) onOpen()
    const notify = () => {
      if (consumeNewSpec()) onOpen()
    }
    newSpecListeners.add(notify)
    return () => {
      newSpecListeners.delete(notify)
    }
  }, [onOpen])
}

export const specWaitsOnYou = (s: Spec): boolean => !!s.canJudge && !s.result && ((s.stage === "draft" && s.ready?.v === s.v) || (!!s.changed && s.ready?.v === s.v) || s.stage === "delivered")

export function specQuickKind(s: Spec): "approve" | "accept" | null {
  if (!specWaitsOnYou(s)) return null
  return s.stage === "delivered" ? "accept" : "approve"
}

export function holdSpecAction(meta: Omit<SpecHoldMeta, "batch">, commit: () => void, batch?: number): void {
  const id = specHoldId(meta.code, meta.ask)
  const full: SpecHoldMeta = batch === undefined ? { ...meta } : { ...meta, batch }
  decisions.set(id, full)
  backNotes.delete(id)
  if (batch === undefined) haptic("generic")
  hold(
    id,
    meta.label,
    () => {
      decisions.delete(id)
      haptic("levelChange")
      commit()
    },
    UNDO_HOLD_MS
  )
}

export function holdSpecBatch(items: readonly { meta: Omit<SpecHoldMeta, "batch">; commit: () => void }[]): void {
  if (!items.length) return
  const batch = nextBatch++
  haptic("generic")
  for (const item of items) holdSpecAction(item.meta, item.commit, batch)
}

export function undoSpecAction(code: string, ask: number): SpecHoldMeta | null {
  const id = specHoldId(code, ask)
  const meta = decisions.get(id) ?? null
  decisions.delete(id)
  const undone = undoHeld(id)
  if (!undone) return null
  if (meta?.kind === "back" && meta.note !== undefined) backNotes.set(id, meta.note)
  haptic("levelChange")
  return meta
}

export function takeRestoredBackNote(code: string, ask: number): string | null {
  const id = specHoldId(code, ask)
  const note = backNotes.get(id) ?? null
  if (note !== null) backNotes.delete(id)
  return note
}

export function undoSpecBatch(code: string, asks: readonly number[]): number {
  let count = 0
  for (const ask of asks) {
    const id = specHoldId(code, ask)
    decisions.delete(id)
    if (undoHeld(id)) count++
  }
  if (count > 0) haptic("levelChange")
  return count
}

export function useSpecHold(code: string, ask: number): SpecHold | null {
  const all = useHeld()
  const id = specHoldId(code, ask)
  const held = all.find((h) => h.id === id)
  if (!held) return null
  const meta = decisions.get(id)
  return meta ? { held, meta } : null
}

export function useSpecHolds(code: string): ReadonlyMap<number, SpecHold> {
  const all = useHeld()
  const map = new Map<number, SpecHold>()
  const prefix = `spec:${code}:`
  for (const held of all) {
    if (!held.id.startsWith(prefix)) continue
    const meta = decisions.get(held.id)
    if (meta) map.set(meta.ask, { held, meta })
  }
  return map
}

export function toggleSpecBox(code: string, spec: Pick<Spec, "ask" | "text">, itemText: string, on: boolean, label: string, write: (text: string) => void): { allDone: boolean; text: string } | null {
  const id = specBoxesId(code, spec.ask)
  const existing = boxesMap.get(id)
  const current = existing?.text ?? wordsRaw(spec.text)
  const baseText = existing?.baseText ?? wordsRaw(spec.text)
  const next = tickDoneWhen(current, itemText, on)
  if (!("text" in next)) return null
  const boxes = next.text.match(/^\s*[-*+]\s+\[([ xX])\]/gm) ?? []
  const ticked = boxes.filter((b) => /\[[xX]\]/.test(b)).length
  const allDone = boxes.length > 0 && ticked === boxes.length && on
  if (next.text === baseText) {
    boxesMap.delete(id)
    undoHeld(id)
    haptic("alignment")
    return { allDone, text: next.text }
  }
  boxesMap.set(id, { code, ask: spec.ask, baseText, text: next.text })
  haptic(allDone ? "levelChange" : "alignment")
  hold(
    id,
    label,
    () => {
      const latest = boxesMap.get(id)
      boxesMap.delete(id)
      if (latest) write(latest.text)
    },
    UNDO_HOLD_MS
  )
  return { allDone, text: next.text }
}

export function undoSpecBoxes(code: string, ask: number): boolean {
  const id = specBoxesId(code, ask)
  boxesMap.delete(id)
  const undone = undoHeld(id)
  if (undone) haptic("levelChange")
  return !!undone
}

export function useSpecBoxesHold(code: string, ask: number): { held: Held; text: string } | null {
  const all = useHeld()
  const id = specBoxesId(code, ask)
  const held = all.find((h) => h.id === id)
  if (!held) return null
  const meta = boxesMap.get(id)
  return meta ? { held, text: meta.text } : null
}

export function holdSpecSave(code: string, ask: number, text: string, label: string, write: (text: string) => void): void {
  const id = specSaveId(code, ask)
  savesMap.set(id, { code, ask, text })
  haptic("generic")
  hold(
    id,
    label,
    () => {
      const latest = savesMap.get(id)
      savesMap.delete(id)
      haptic("levelChange")
      if (latest) write(latest.text)
    },
    UNDO_HOLD_MS
  )
}

export function undoSpecSave(code: string, ask: number): boolean {
  const id = specSaveId(code, ask)
  savesMap.delete(id)
  const undone = undoHeld(id)
  if (undone) haptic("levelChange")
  return !!undone
}

export function useSpecSaveHold(code: string, ask: number): { held: Held; text: string } | null {
  const all = useHeld()
  const id = specSaveId(code, ask)
  const held = all.find((h) => h.id === id)
  if (!held) return null
  const meta = savesMap.get(id)
  return meta ? { held, text: meta.text } : null
}

export function useSpecPulse(value: string): boolean {
  const [prev, setPrev] = useState(value)
  const [pop, setPop] = useState(false)
  if (prev !== value) {
    setPrev(value)
    setPop(true)
  }
  useEffect(() => {
    if (!pop) return
    const timer = window.setTimeout(() => setPop(false), 180)
    return () => window.clearTimeout(timer)
  }, [pop])
  return pop
}

export function resetSpecHoldsForTest(): void {
  decisions.clear()
  boxesMap.clear()
  savesMap.clear()
  backNotes.clear()
  wantNewSpec = false
}
