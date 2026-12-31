import "~/i18n/en/specs"
import { useEffect, useState, useSyncExternalStore } from "react"

import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { announce } from "~/kit/toasts"
import type { Actions, Spec, SpecRead, SpecSent } from "~/model"
import { applyMarks, boxesIn, carryBoxes, markedBox, markOf, sameWords, type BoxMark } from "~/specs/boxes"
import { needsYou } from "~/specs/read"
import { heldNow, hold, settleHeld, undoHeld, useHeld, type Held } from "~/v2/held"
import { wordsRaw, wrote } from "~/words"

export type SpecHoldKind = "approve" | "accept" | "back" | "cancel" | "delete"

type Which = Pick<Spec, "ask" | "born">
type SpecDecision = Which & { code: string; label: string } & ({ kind: Exclude<SpecHoldKind, "back"> } | { kind: "back"; note: string })

export type SpecHoldMeta = SpecDecision & { batch?: number }

export interface ReturnedEdit {
  v: number
  base: string
  text: string
}

export interface SpecHold {
  held: Held
  meta: SpecHoldMeta
}

const specHoldId = (code: string, { ask, born }: Which): string => `spec:${code}:${ask}:${born}`
const specDropId = (code: string, { ask, born }: Which): string => `spec-drop:${code}:${ask}:${born}`
const specBoxesId = (code: string, { ask, born }: Which): string => `spec-boxes:${code}:${ask}:${born}`
const specSaveId = (code: string, { ask, born }: Which): string => `spec-save:${code}:${ask}:${born}`

const holdIdOf = (meta: SpecHoldMeta): string => (meta.kind === "cancel" || meta.kind === "delete" ? specDropId : specHoldId)(meta.code, meta)

const decisions = new Map<string, SpecHoldMeta>()
const boxesMap = new Map<string, readonly BoxMark[]>()
const savesMap = new Map<string, ReturnedEdit>()
let saving: ReadonlySet<string> = new Set()
const sending = new Map<string, Promise<boolean>>()
const unsure = new Set<string>()
let lost = new WeakSet<ReturnedEdit>()
const lastDecision = new Map<string, number>()
const backNotes = new Map<string, { decision: number; note: string }>()
const edits = new Map<string, ReturnedEdit[]>()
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

const onReturned = (l: () => void): (() => void) => {
  returnListeners.add(l)
  return () => void returnListeners.delete(l)
}

function decided(key: string): number {
  const decision = nextDecision++
  lastDecision.set(key, decision)
  return decision
}

function returnNote(key: string, decision: number, note: string): void {
  if ((backNotes.get(key)?.decision ?? 0) > decision) return
  backNotes.set(key, { decision, note })
  tellReturned()
}

export function holdSpecAction(meta: SpecDecision, commit: (decision: number) => void, batch?: number): void {
  const id = holdIdOf(meta)
  const key = specHoldId(meta.code, meta)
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
      if (meta.kind === "back") return returnNote(key, decision, meta.note)
      if (lastDecision.get(key) !== decision) return
      if (before === undefined) lastDecision.delete(key)
      else lastDecision.set(key, before)
      tellReturned()
    }
  )
}

function setSave(id: string, edit: ReturnedEdit | null): void {
  if (edit) savesMap.set(id, edit)
  else savesMap.delete(id)
  saving = new Set(savesMap.keys())
  tellReturned()
}

export function useSpecSaving(): (code: string, spec: Which) => boolean {
  const now = () => saving
  const ids = useSyncExternalStore(onReturned, now, now)
  return (code, spec) => ids.has(specSaveId(code, spec))
}

function returnEdit(id: string, edit: ReturnedEdit): void {
  lost.add(edit)
  edits.set(id, [...(edits.get(id) ?? []), edit])
  tellReturned()
}

function inTurn(key: string, send: () => Promise<SpecSent>): Promise<boolean> {
  if (unsure.has(key)) announce(t("specs.held.waits"))
  const landed = (sending.get(key) ?? Promise.resolve()).then(send).then((sent) => {
    if (sent.kind !== "unsure") return sent.kind === "landed"
    unsure.add(key)
    return sent.known.finally(() => unsure.delete(key))
  })
  sending.set(key, landed)
  void landed.then(() => {
    if (sending.get(key) === landed) sending.delete(key)
  })
  return landed
}

function savedText(code: string, spec: SpecRead): string | null {
  const save = savesMap.get(specSaveId(code, spec))
  return save ? carryBoxes(save.base, wordsRaw(spec.text), save.text) : null
}

const readNow = (code: string, spec: SpecRead): SpecRead => ({
  ask: spec.ask,
  born: spec.born,
  text: wrote(applyMarks(savedText(code, spec) ?? wordsRaw(spec.text), boxesMap.get(specBoxesId(code, spec)) ?? [])),
})

function deciding(code: string, spec: SpecRead, send: (read: SpecRead) => Promise<SpecSent>, note?: string): (decision?: number) => Promise<void> {
  const read = readNow(code, spec)
  const save = savesMap.get(specSaveId(code, spec))
  const key = specHoldId(code, spec)
  return async (decision = decided(key)) => {
    const landed = await inTurn(key, async () => {
      if (!save || !lost.has(save)) return send(read)
      announce(t("specs.held.edit.lost"), "error")
      return { kind: "unsent" }
    })
    if (!landed && note !== undefined) returnNote(key, decision, note)
  }
}

export const judging = (actions: Pick<Actions, "judgeSpec">, code: string, spec: SpecRead, verdict: Parameters<Actions["judgeSpec"]>[2], note?: string) =>
  deciding(code, spec, (read) => actions.judgeSpec(code, read, verdict, note), note)

export const approving = (actions: Pick<Actions, "approveSpec">, code: string, spec: SpecRead) => deciding(code, spec, (read) => actions.approveSpec(code, read))

export function holdSpecDelete(code: string, { ask, born }: Which, label: string, remove: () => void, stillHere: () => boolean, leave: () => void): void {
  holdSpecAction({ kind: "delete", code, ask, born, label }, () => {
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

const shownHoldId = (code: string, spec: Which, ids: ReadonlySet<string>): string | null => {
  const drop = specDropId(code, spec)
  if (ids.has(drop) && decisions.has(drop)) return drop
  const plain = specHoldId(code, spec)
  return ids.has(plain) && decisions.has(plain) ? plain : null
}

export function undoSpecAction(code: string, spec: Which): SpecHoldMeta | null {
  const id = shownHoldId(code, spec, new Set(heldNow().map((h) => h.id)))
  if (!id) return null
  const meta = decisions.get(id) ?? null
  if (!undoHeld(id)) return null
  haptic("levelChange")
  return meta
}

export function takeRestoredBackNote(code: string, spec: Which): string | null {
  const key = specHoldId(code, spec)
  const kept = backNotes.get(key)
  if (!kept || kept.decision !== lastDecision.get(key)) return null
  backNotes.delete(key)
  return kept.note
}

export const takeReturnedEdit = (code: string, spec: Which): ReturnedEdit | null => edits.get(specSaveId(code, spec))?.shift() ?? null

export function useReturned<T>(from: (code: string, spec: Which) => T | null, code: string, { ask, born }: Which, shows: boolean, give: (back: T) => void): void {
  useEffect(() => {
    if (!shows) return
    const take = () => {
      const back = from(code, { ask, born })
      if (back !== null) give(back)
    }
    take()
    return onReturned(take)
  }, [from, code, ask, born, shows, give])
}

export function undoSpecBatch(code: string, batch: number): number {
  const ids = [...decisions].filter(([, meta]) => meta.code === code && meta.batch === batch).map(([id]) => id)
  let count = 0
  for (const id of ids) if (undoHeld(id)) count++
  if (count > 0) haptic("levelChange")
  return count
}

export function useSpecHold(code: string, spec: Which | undefined): SpecHold | null {
  const all = useHeld()
  const id = spec && shownHoldId(code, spec, new Set(all.map((h) => h.id)))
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
    const was = map.get(meta.born)
    if (!was || held.id.startsWith("spec-drop:")) map.set(meta.born, { held, meta })
  }
  return map
}

export function toggleSpecBox(code: string, spec: SpecRead, at: number, on: boolean, label: string, send: (marks: readonly BoxMark[]) => Promise<SpecSent>): { allDone: boolean; text: string } | null {
  const id = specBoxesId(code, spec)
  const base = wordsRaw(spec.text)
  const were = boxesIn(base)
  const box = were[at]
  if (!box) return null
  const others = (boxesMap.get(id) ?? []).filter((mark) => {
    const marked = markedBox(were, mark)
    return "why" in marked || marked.at !== at
  })
  const marks = box.done === on ? others : [...others, markOf(were, at, on)]
  const text = applyMarks(base, marks)
  const allDone = on && boxesIn(text).every((b) => b.done || !b.listed)
  if (!marks.length) {
    undoHeld(id)
    haptic("alignment")
    return { allDone, text }
  }
  boxesMap.set(id, marks)
  haptic(allDone ? "levelChange" : "alignment")
  hold(
    id,
    label,
    () => {
      boxesMap.delete(id)
      void inTurn(specHoldId(code, spec), () => send(marks))
    },
    UNDO_HOLD_MS,
    () => {
      boxesMap.delete(id)
    }
  )
  return { allDone, text }
}

export function undoSpecBoxes(code: string, spec: Which): boolean {
  const undone = undoHeld(specBoxesId(code, spec))
  if (undone) haptic("levelChange")
  return !!undone
}

export function useSpecBoxesHold(code: string, spec: Which): { held: Held; marks: readonly BoxMark[] } | null {
  const all = useHeld()
  const id = specBoxesId(code, spec)
  const held = all.find((h) => h.id === id)
  const marks = boxesMap.get(id)
  return held && marks ? { held, marks } : null
}

export function specSaveOnItsWay(code: string, spec: Which): boolean {
  const id = specSaveId(code, spec)
  if (!savesMap.has(id) || heldNow().some((h) => h.id === id)) return false
  announce(t("specs.held.edit.waits"))
  return true
}

export function holdSpecSave(code: string, spec: SpecRead & Pick<Spec, "v">, text: string, from: string, label: string, send: (read: SpecRead, text: string) => Promise<SpecSent>): boolean {
  if (specSaveOnItsWay(code, spec)) return false
  const id = specSaveId(code, spec)
  const waiting = savesMap.get(id)
  const goesOn = !!waiting && sameWords(waiting.text, from)
  if (waiting && !goesOn) returnEdit(id, waiting)
  const edit: ReturnedEdit = { v: spec.v, base: goesOn ? waiting.base : from, text }
  settleHeld(specBoxesId(code, spec))
  setSave(id, edit)
  haptic("generic")
  hold(
    id,
    label,
    () => {
      haptic("levelChange")
      void inTurn(specHoldId(code, spec), () => send({ ask: spec.ask, born: spec.born, text: wrote(edit.base) }, text)).then((landed) => {
        setSave(id, null)
        if (!landed) returnEdit(id, edit)
      })
    },
    UNDO_HOLD_MS,
    () => {
      setSave(id, null)
    }
  )
  return true
}

export function undoSpecSave(code: string, spec: Which): boolean {
  const undone = undoHeld(specSaveId(code, spec))
  if (undone) haptic("levelChange")
  return !!undone
}

export function useSpecSaveHold(code: string, spec: SpecRead): { held: Held | undefined; text: string | null } | null {
  const id = specSaveId(code, spec)
  const held = useHeld().find((h) => h.id === id)
  const now = () => savesMap.get(id)
  return useSyncExternalStore(onReturned, now, now) ? { held, text: savedText(code, spec) } : null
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
  saving = new Set()
  sending.clear()
  unsure.clear()
  lost = new WeakSet()
  lastDecision.clear()
  backNotes.clear()
  edits.clear()
  nextBatch = 1
  wantNewSpec = false
}
