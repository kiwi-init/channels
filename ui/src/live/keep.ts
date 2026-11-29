import { useState } from "react"

import type { Message } from "~/model"
import { shownSame } from "~/words"

const NEAR = 4

export function keepSame(prev: Message[], next: Message[]): Message[] {
  if (!prev.length) return next
  let places: Map<number, number> | undefined
  let top: number | undefined
  let shift = 0
  let changed = prev.length !== next.length
  const newer = (seq: number): boolean => {
    top ??= prev.reduce((most, m) => Math.max(most, m.seq), -Infinity)
    return seq > top
  }
  const placeOf = (seq: number, from: number): number | undefined => {
    for (let at = from; at < prev.length && at < from + NEAR; at++) if (prev[at]?.seq === seq) return at
    if (newer(seq)) return undefined
    places ??= new Map(prev.map((m, at) => [m.seq, at]))
    return places.get(seq)
  }
  const out = next.map((m, i) => {
    let was: Message | undefined = prev[i + shift]
    if (was?.seq !== m.seq) {
      const at = placeOf(m.seq, Math.max(0, i + shift))
      was = at === undefined ? undefined : prev[at]
      if (at !== undefined) shift = at - i
    }
    const kept = was && shownSame(was, m) ? was : m
    if (kept !== prev[i]) changed = true
    return kept
  })
  return changed ? out : prev
}

const inPlace = (): undefined => undefined

export function keptList<T>(prev: T[], next: T[], keyOf: (item: T) => unknown = inPlace): T[] {
  if (prev === next || !prev.length) return next
  let places: Map<unknown, T> | undefined
  let changed = prev.length !== next.length
  const out = next.map((item, i) => {
    const there = prev[i]
    const key = keyOf(item)
    const was = there !== undefined && keyOf(there) === key ? there : (places ??= new Map(prev.map((p) => [keyOf(p), p]))).get(key)
    const kept = was !== undefined && shownSame(was, item) ? was : item
    if (kept !== there) changed = true
    return kept
  })
  return changed ? out : prev
}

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
