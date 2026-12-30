import { useEffect, useState } from "react"

import { doneWhen, tickDoneWhen, unticked } from "@kiwi/core/state.ts"

import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import type { Actions, App, Spec } from "~/model"
import { needsYou } from "~/specs/read"
import { heldNow, hold, settleHeld, undoHeld, useHeld, type Held } from "~/v2/held"
import { wordsRaw } from "~/words"

export type SpecHoldKind = "approve" | "accept" | "back" | "cancel" | "delete"

type SpecDecision = { code: string; ask: number; label: string } & ({ kind: Exclude<SpecHoldKind, "back"> } | { kind: "back"; note: string; born: number })

export type SpecHoldMeta = SpecDecision & { batch?: number }

export interface ReturnedEdit {
  born: number
  v: number
  text: string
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
const savesMap = new Map<string, { base: string; text: string }>()
const writing = new Map<string, Promise<unknown>>()
const lastDecision = new Map<string, number>()
const backNotes = new Map<string, { born: number; decision: number; note: string }>()
const edits = new Map<string, ReturnedEdit>()
const returnListeners = new Set<() => void>()

let nextBatch = 1
let nextDecision = 1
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

function tellReturned(): void {
  for (const l of returnListeners) l()
}

function decided(key: string): number {
  const decision = nextDecision++
  lastDecision.set(key, decision)
  return decision
}

function returnNote(key: string, born: number, decision: number, note: string): void {
  if ((backNotes.get(key)?.decision ?? 0) > decision) return
  backNotes.set(key, { born, decision, note })
  tellReturned()
}

export function holdSpecAction(meta: SpecDecision, commit: (decision: number) => void, batch?: number): void {
  const id = holdIdOf(meta)
  const key = specHoldId(meta.code, meta.ask)
  const before = lastDecision.get(key)
  const decision = decided(key)
  decisions.set(id, batch === undefined ? { ...meta } : { ...meta, batch })
  if (batch === undefined) haptic("generic")
  hold(
    id,
    meta.label,
    () => {
      decisions.delete(id)
      haptic("levelChange")
      commit(decision)
    },
    UNDO_HOLD_MS,
    () => {
      decisions.delete(id)
      if (meta.kind === "back") return returnNote(key, meta.born, decision, meta.note)
      if (lastDecision.get(key) !== decision) return
      if (before === undefined) lastDecision.delete(key)
      else lastDecision.set(key, before)
      tellReturned()
    }
  )
}

function write(key: string, sending: unknown): Promise<unknown> {
  const all = Promise.all([writing.get(key), sending]).then(([, sent]) => sent)
  writing.set(key, all)
  void all.finally(() => {
    if (writing.get(key) === all) writing.delete(key)
  })
  return all
}

export const evenLines = (text: string): string => text.replace(/\r\n?/g, "\n").trim()
export const sameWords = (a: string, b: string): boolean => unticked(evenLines(a)) === unticked(evenLines(b))

function savedText(code: string, spec: Pick<Spec, "ask" | "text">): string | null {
  const save = savesMap.get(specSaveId(code, spec.ask))
  const now = wordsRaw(spec.text)
  return save && sameWords(save.base, now) ? carryBoxes(save.base, now, save.text) : null
}

const specSeen = (code: string, spec: Pick<Spec, "ask" | "text">): string => applyBoxes(savedText(code, spec) ?? wordsRaw(spec.text), boxesMap.get(specBoxesId(code, spec.ask)) ?? new Map())

export function judging(
  actions: Pick<Actions, "judgeSpec">,
  code: string,
  spec: Pick<Spec, "ask" | "born" | "text">,
  verdict: Parameters<Actions["judgeSpec"]>[2],
  note?: string
): (decision?: number) => Promise<void> {
  const seen = specSeen(code, spec)
  const key = specHoldId(code, spec.ask)
  return async (decision = decided(key)) => {
    const before = writing.get(key)
    if (before) await before
    const sent = await actions.judgeSpec(code, spec.ask, verdict, seen, note)
    if (!sent && note !== undefined) returnNote(key, spec.born, decision, note)
  }
}

export function holdSpecDelete(code: string, ask: number, label: string, remove: () => void, stillHere: () => boolean, leave: () => void): void {
  holdSpecAction({ kind: "delete", code, ask, label }, () => {
    const here = stillHere()
    remove()
    if (here) leave()
  })
}

export function holdSpecBatch(items: readonly { meta: SpecDecision; commit: (decision: number) => void }[]): void {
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

export function takeRestoredBackNote(code: string, { ask, born }: Pick<Spec, "ask" | "born">): string | null {
  const key = specHoldId(code, ask)
  const kept = backNotes.get(key)
  if (!kept || kept.born !== born || kept.decision !== lastDecision.get(key)) return null
  backNotes.delete(key)
  return kept.note
}

export function takeReturnedEdit(code: string, { ask, born }: Pick<Spec, "ask" | "born">): ReturnedEdit | null {
  const key = specSaveId(code, ask)
  const kept = edits.get(key)
  if (kept?.born !== born) return null
  edits.delete(key)
  return kept
}

export function useReturned<T>(
  from: (code: string, spec: Pick<Spec, "ask" | "born">) => T | null,
  code: string,
  { ask, born }: Pick<Spec, "ask" | "born">,
  shows: boolean,
  give: (back: T) => void
): void {
  useEffect(() => {
    if (!shows) return
    const take = () => {
      const back = from(code, { ask, born })
      if (back !== null) give(back)
    }
    take()
    returnListeners.add(take)
    return () => {
      returnListeners.delete(take)
    }
  }, [from, code, ask, born, shows, give])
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
  send: (text: string) => unknown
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
      if (ticked !== now) void write(specHoldId(code, spec.ask), send(ticked))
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

export function holdSpecSave(
  code: string,
  { ask, born, v, text: shown }: Pick<Spec, "ask" | "born" | "v" | "text">,
  text: string,
  label: string,
  latest: () => string | null,
  send: (text: string, from: string) => unknown
): void {
  const id = specSaveId(code, ask)
  const base = wordsRaw(shown)
  settleHeld(specBoxesId(code, ask))
  savesMap.set(id, { base, text })
  edits.delete(id)
  haptic("generic")
  hold(
    id,
    label,
    () => {
      savesMap.delete(id)
      haptic("levelChange")
      const now = latest()
      void write(specHoldId(code, ask), send(now === null ? text : carryBoxes(base, now, text), base)).then((sent) => {
        if (sent !== false || savesMap.has(id)) return
        edits.set(id, { born, v, text })
        tellReturned()
      })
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

export function useSpecSaveHold(code: string, spec: Pick<Spec, "ask" | "text">): { held: Held; text: string | null } | null {
  const all = useHeld()
  const held = all.find((h) => h.id === specSaveId(code, spec.ask))
  return held ? { held, text: savedText(code, spec) } : null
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
  writing.clear()
  lastDecision.clear()
  backNotes.clear()
  edits.clear()
  nextBatch = 1
  wantNewSpec = false
}
