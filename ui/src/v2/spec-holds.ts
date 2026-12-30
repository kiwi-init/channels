import { useEffect, useState } from "react"

import { doneWhen, tickDoneWhen } from "@kiwi/core/state.ts"

import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import type { Actions, App, Spec } from "~/model"
import { needsYou } from "~/specs/read"
import { heldNow, hold, settleHeld, undoHeld, useHeld, type Held } from "~/v2/held"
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

const specHoldId = (code: string, ask: number): string => `spec:${code}:${ask}`
const specDropId = (code: string, ask: number): string => `spec-drop:${code}:${ask}`
const specBoxesId = (code: string, ask: number): string => `spec-boxes:${code}:${ask}`
const specSaveId = (code: string, ask: number): string => `spec-save:${code}:${ask}`

const holdIdOf = (meta: Pick<SpecHoldMeta, "kind" | "code" | "ask">): string => (meta.kind === "cancel" || meta.kind === "delete" ? specDropId : specHoldId)(meta.code, meta.ask)

const decisions = new Map<string, SpecHoldMeta>()
const boxesMap = new Map<string, Map<string, boolean>>()
const savesMap = new Map<string, string>()
const backNotes = new Map<string, string>()
const noteListeners = new Set<() => void>()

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

export const specWaitsOnYou = (s: Spec): boolean => needsYou(s)

export function specQuickKind(s: Spec): "approve" | "accept" | null {
  if (!specWaitsOnYou(s)) return null
  return s.stage === "delivered" ? "accept" : "approve"
}

export function holdSpecAction(meta: Omit<SpecHoldMeta, "batch">, commit: () => void, batch?: number): void {
  const id = holdIdOf(meta)
  const full: SpecHoldMeta = batch === undefined ? { ...meta } : { ...meta, batch }
  decisions.set(id, full)
  backNotes.delete(specHoldId(meta.code, meta.ask))
  if (batch === undefined) haptic("generic")
  hold(
    id,
    meta.label,
    () => {
      decisions.delete(id)
      haptic("levelChange")
      commit()
    },
    UNDO_HOLD_MS,
    () => {
      decisions.delete(id)
      if (full.kind === "back" && full.note !== undefined) giveBackNote(full.code, full.ask, full.note)
    }
  )
}

function giveBackNote(code: string, ask: number, note: string): void {
  backNotes.set(specHoldId(code, ask), note)
  for (const l of noteListeners) l()
}

function specSeen(code: string, spec: Pick<Spec, "ask" | "text">): readonly string[] {
  const text = wordsRaw(spec.text)
  return [text, applyBoxes(savesMap.get(specSaveId(code, spec.ask)) ?? text, boxesMap.get(specBoxesId(code, spec.ask)) ?? new Map())]
}

export function judging(actions: Pick<Actions, "judgeSpec">, code: string, spec: Pick<Spec, "ask" | "text">, verdict: Parameters<Actions["judgeSpec"]>[2], note?: string): () => Promise<void> {
  const seen = specSeen(code, spec)
  return async () => {
    const sent = await actions.judgeSpec(code, spec.ask, verdict, seen, note)
    if (!sent && note !== undefined && !decisions.has(specHoldId(code, spec.ask))) giveBackNote(code, spec.ask, note)
  }
}

export function holdSpecDelete(code: string, ask: number, label: string, remove: () => void, stillHere: () => boolean, leave: () => void): void {
  holdSpecAction({ kind: "delete", code, ask, label }, () => {
    const here = stillHere()
    remove()
    if (here) leave()
  })
}

export function holdSpecBatch(items: readonly { meta: Omit<SpecHoldMeta, "batch">; commit: () => void }[]): void {
  if (!items.length) return
  const batch = nextBatch++
  haptic("generic")
  for (const item of items) holdSpecAction(item.meta, item.commit, batch)
}

const shownHoldId = (code: string, ask: number, ids: ReadonlySet<string>): string | null => {
  const drop = specDropId(code, ask)
  if (ids.has(drop) && decisions.has(drop)) return drop
  const plain = specHoldId(code, ask)
  return ids.has(plain) && decisions.has(plain) ? plain : null
}

export function undoSpecAction(code: string, ask: number): SpecHoldMeta | null {
  const id = shownHoldId(code, ask, new Set(heldNow().map((h) => h.id)))
  if (!id) return null
  const meta = decisions.get(id) ?? null
  if (!undoHeld(id)) return null
  haptic("levelChange")
  return meta
}

export function takeRestoredBackNote(code: string, ask: number): string | null {
  const id = specHoldId(code, ask)
  const note = backNotes.get(id) ?? null
  if (note !== null) backNotes.delete(id)
  return note
}

export function useRestoredBackNote(code: string, ask: number, held: boolean, restore: (note: string) => void): void {
  useEffect(() => {
    if (held) return
    const take = () => {
      const note = takeRestoredBackNote(code, ask)
      if (note !== null) restore(note)
    }
    take()
    noteListeners.add(take)
    return () => {
      noteListeners.delete(take)
    }
  }, [code, ask, held, restore])
}

export function undoSpecBatch(code: string, batch: number): number {
  const ids = [...decisions].filter(([, meta]) => meta.code === code && meta.batch === batch).map(([id]) => id)
  let count = 0
  for (const id of ids) if (undoHeld(id)) count++
  if (count > 0) haptic("levelChange")
  return count
}

export function useSpecHold(code: string, ask: number): SpecHold | null {
  const all = useHeld()
  const id = shownHoldId(code, ask, new Set(all.map((h) => h.id)))
  const held = id ? all.find((h) => h.id === id) : undefined
  const meta = id ? decisions.get(id) : undefined
  return held && meta ? { held, meta } : null
}

export function useSpecHolds(code: string): ReadonlyMap<number, SpecHold> {
  const all = useHeld()
  const map = new Map<number, SpecHold>()
  for (const held of all) {
    if (!held.id.startsWith(`spec:${code}:`) && !held.id.startsWith(`spec-drop:${code}:`)) continue
    const meta = decisions.get(held.id)
    if (!meta) continue
    const was = map.get(meta.ask)
    if (!was || held.id.startsWith("spec-drop:")) map.set(meta.ask, { held, meta })
  }
  return map
}

export function latestSpecText(now: (() => App) | undefined, code: string, spec: Pick<Spec, "ask" | "text">): string | null {
  const channel = now?.().channel
  if (channel?.code !== code) return wordsRaw(spec.text)
  const found = channel.specs?.find((s) => s.ask === spec.ask)
  return found ? wordsRaw(found.text) : null
}

export function applyBoxes(text: string, changes: ReadonlyMap<string, boolean>): string {
  let next = text
  for (const [item, on] of changes) {
    const ticked = tickDoneWhen(next, item, on)
    if ("text" in ticked) next = ticked.text
  }
  return next
}

function carryBoxes(from: string, to: string, onto: string): string {
  const was = new Map(doneWhen(from).map((b) => [b.text, b.done]))
  const changes = new Map<string, boolean>()
  for (const b of doneWhen(to)) if (was.has(b.text) && was.get(b.text) !== b.done) changes.set(b.text, b.done)
  return applyBoxes(onto, changes)
}

export function toggleSpecBox(
  code: string,
  spec: Pick<Spec, "ask" | "text">,
  itemText: string,
  on: boolean,
  label: string,
  latest: () => string | null,
  write: (text: string) => void
): { allDone: boolean; text: string } | null {
  const id = specBoxesId(code, spec.ask)
  const base = wordsRaw(spec.text)
  const changes = new Map(boxesMap.get(id))
  const next = tickDoneWhen(applyBoxes(base, changes), itemText, on)
  if (!("text" in next)) return null
  const already = tickDoneWhen(base, itemText, on)
  if ("text" in already && already.text === base) changes.delete(itemText)
  else changes.set(itemText, on)
  const boxes = doneWhen(next.text)
  const allDone = boxes.length > 0 && on && boxes.every((b) => b.done)
  if (!changes.size) {
    undoHeld(id)
    haptic("alignment")
    return { allDone, text: next.text }
  }
  boxesMap.set(id, changes)
  haptic(allDone ? "levelChange" : "alignment")
  hold(
    id,
    label,
    () => {
      boxesMap.delete(id)
      const now = latest()
      if (now === null) return
      const ticked = applyBoxes(now, changes)
      if (ticked !== now) write(ticked)
    },
    UNDO_HOLD_MS,
    () => {
      boxesMap.delete(id)
    }
  )
  return { allDone, text: next.text }
}

export function undoSpecBoxes(code: string, ask: number): boolean {
  const undone = undoHeld(specBoxesId(code, ask))
  if (undone) haptic("levelChange")
  return !!undone
}

export function useSpecBoxesHold(code: string, ask: number): { held: Held; changes: ReadonlyMap<string, boolean> } | null {
  const all = useHeld()
  const id = specBoxesId(code, ask)
  const held = all.find((h) => h.id === id)
  const changes = boxesMap.get(id)
  return held && changes ? { held, changes } : null
}

export function holdSpecSave(code: string, ask: number, base: string, text: string, label: string, latest: () => string | null, write: (text: string) => void): void {
  const id = specSaveId(code, ask)
  settleHeld(specBoxesId(code, ask))
  savesMap.set(id, text)
  haptic("generic")
  hold(
    id,
    label,
    () => {
      savesMap.delete(id)
      haptic("levelChange")
      const now = latest()
      write(now === null ? text : carryBoxes(base, now, text))
    },
    UNDO_HOLD_MS,
    () => {
      savesMap.delete(id)
    }
  )
}

export function undoSpecSave(code: string, ask: number): boolean {
  const undone = undoHeld(specSaveId(code, ask))
  if (undone) haptic("levelChange")
  return !!undone
}

export function useSpecSaveHold(code: string, ask: number): { held: Held; text: string } | null {
  const all = useHeld()
  const id = specSaveId(code, ask)
  const held = all.find((h) => h.id === id)
  const text = savesMap.get(id)
  return held && text !== undefined ? { held, text } : null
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
  nextBatch = 1
  wantNewSpec = false
}
