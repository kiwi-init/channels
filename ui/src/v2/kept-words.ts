import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"

import { store } from "~/live/value"
import { type Go, type Nav, navigate } from "~/nav"

const NOTHING: ReadonlyMap<string, never> = new Map<string, never>()
const forgetters = new Set<(code?: string) => void>()

export function keeper<T>() {
  const all = store<ReadonlyMap<string, ReadonlyMap<string, T>>>(new Map())
  const put = (code: string, fields: ReadonlyMap<string, T>) => {
    const next = new Map(all.get())
    if (fields.size) next.set(code, fields)
    else next.delete(code)
    all.set(next)
  }
  const of = (code: string): ReadonlyMap<string, T> => all.get().get(code) ?? NOTHING
  forgetters.add((code) => {
    if (code === undefined) all.set(new Map())
    else if (all.get().has(code)) put(code, NOTHING)
  })
  return {
    in: of,
    get: (code: string, field: string): T | undefined => of(code).get(field),
    keep: (code: string, field: string, value: T) => put(code, new Map(of(code)).set(field, value)),
    drop: (code: string, field: string) => {
      if (!of(code).has(field)) return
      const left = new Map(of(code))
      left.delete(field)
      put(code, left)
    },
    useIn: (code: string): ReadonlyMap<string, T> => useSyncExternalStore(all.subscribe, all.get, all.get).get(code) ?? NOTHING,
  }
}

export function forgetKeptWords(code?: string): void {
  for (const forget of forgetters) forget(code)
}

export interface Draft {
  text: string
  base: string
  saving?: true
}

const same = (a: string, b: string | undefined): boolean => b !== undefined && a.trim() === b.trim()

export const unsaved = (draft: Draft | undefined, saved: string | undefined): Draft | undefined => (draft && !same(draft.text, saved) && !same(draft.text, draft.base) ? draft : undefined)

export const wordsIn = (draft: Draft | undefined, saved: string | undefined): string => (draft && (unsaved(draft, saved) || same(draft.text, saved)) ? draft.text : (saved ?? ""))

export function typedOver(draft: Draft | undefined, saved: string | undefined, text: string): Draft | undefined {
  if (text === saved) return undefined
  if (same(text, saved)) return { text, base: saved ?? "" }
  return { text, base: unsaved(draft, saved)?.base ?? saved ?? "" }
}

export function movedOn(draft: Draft, saved: string | undefined): "changed" | "gone" | null {
  if (draft.saving) return null
  if (saved === undefined) return "gone"
  return same(saved, draft.base) ? null : "changed"
}

export const drafts = keeper<Draft>()

export async function saveDrafts(code: string, given: ReadonlyMap<string, Draft>, save: () => Promise<boolean>): Promise<boolean> {
  const sending = [...given].map(([field, draft]) => ({ field, draft, sent: { ...draft, saving: true } satisfies Draft }))
  for (const { field, sent } of sending) drafts.keep(code, field, sent)
  const ok = await save()
  const still = sending.filter(({ field, sent }) => drafts.get(code, field) === sent)
  for (const { field, draft } of still) {
    if (ok) drafts.drop(code, field)
    else drafts.keep(code, field, { text: draft.text, base: draft.base })
  }
  return ok && still.length === sending.length
}

export const saveDraft = (code: string, field: string, draft: Draft, save: (text: string) => Promise<boolean>): Promise<boolean> =>
  saveDrafts(code, new Map([[field, draft]]), () => save(draft.text.trim()))

export const caughtUp = (draft: Draft, saved: string | undefined): Draft =>
  !draft.saving && saved !== undefined && !same(saved, draft.base) && same(saved, draft.text) ? { ...draft, base: saved } : draft

const TYPED = "input, textarea, [contenteditable]"

function saveOnLeave(): void {
  const at = document.activeElement
  if (at instanceof HTMLElement && at.matches(TYPED) && at.closest("[aria-modal='true']")) at.blur()
}

export const closesSheet = (at: Nav, next: Nav): boolean =>
  (at.modal !== null && next.modal !== at.modal) || (at.dialog !== null && next.dialog !== at.dialog) || (at.page === "settings" && next.page !== "settings")

export function useSaveOnLeave(nav: Nav, goTo: (go: Go) => void): (go: Go) => void {
  const at = useRef(nav)
  const composing = useRef(false)
  useEffect(() => {
    at.current = nav
  }, [nav])
  useEffect(() => {
    const start = () => void (composing.current = true)
    const end = () => void (composing.current = false)
    window.addEventListener("compositionstart", start, true)
    window.addEventListener("compositionend", end, true)
    return () => {
      window.removeEventListener("compositionstart", start, true)
      window.removeEventListener("compositionend", end, true)
    }
  }, [])
  return useCallback(
    (to) => {
      if (!composing.current && closesSheet(at.current, navigate(at.current, to))) saveOnLeave()
      goTo(to)
    },
    [goTo]
  )
}
