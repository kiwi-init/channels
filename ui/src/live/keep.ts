import { useState } from "react"

import type { Message } from "~/model"
import { shownSame } from "~/words"

const NEAR = 4

const inPlace = (): undefined => undefined

export function keptList<T>(prev: T[], next: T[], keyOf: (item: T) => unknown = inPlace): T[] {
  if (prev === next || !prev.length) return next
  let places: Map<unknown, number> | undefined
  let top: number | undefined
  let shift = 0
  let changed = prev.length !== next.length
  const placeOf = (key: unknown, from: number): number | undefined => {
    for (let at = from; at < prev.length && at < from + NEAR; at++) if (keyOf(prev[at] as T) === key) return at
    if (typeof key === "number" && key > (top ??= prev.reduce((most, item) => Math.max(most, Number(keyOf(item))), -Infinity))) return undefined
    places ??= new Map(prev.map((item, at) => [keyOf(item), at]))
    return places.get(key)
  }
  const out = next.map((item, i) => {
    const at = placeOf(keyOf(item), Math.max(0, i + shift))
    const was = at === undefined ? undefined : prev[at]
    if (at !== undefined) shift = at - i
    const kept = was !== undefined && shownSame(was, item) ? was : item
    if (kept !== prev[i]) changed = true
    return kept
  })
  return changed ? out : prev
}

const seqOf = (m: Message): number => m.seq

export const keepSame = (prev: Message[], next: Message[]): Message[] => keptList(prev, next, seqOf)

function keeper<T>(): (list: T[], keyOf?: (item: T) => unknown) => T[] {
  let last: T[] = []
  return (list, keyOf) => (last = keptList(last, list, keyOf))
}

export function useKept<T>(list: T[], keyOf?: (item: T) => unknown): T[] {
  const [keep] = useState(() => keeper<T>())
  return keep(list, keyOf)
}

const KEPT_CHANNELS = 2

const last = new Map<string, Message[]>()

export function kept(code: string, next: Message[]): Message[] {
  const out = keepSame(last.get(code) ?? [], next)
  last.delete(code)
  last.set(code, out)
  for (const old of last.keys()) {
    if (last.size <= KEPT_CHANNELS) break
    last.delete(old)
  }
  return out
}

export const keptCodes = (): string[] => [...last.keys()]
