import { useSyncExternalStore } from "react"
import { roomSeenKey } from "@kiwi/app/rooms.ts"
import { seenAt, seenIn } from "@kiwi/app/threads.ts"
import { GENERAL_ROOM } from "@kiwi/core/protocol.ts"

const splitKey = (room: string): string => `kiwi:asides-from:${room}`
const togetherKey = (room: string): string => `kiwi:asides-together:${room}`
const hereKey = (room: string): string => `kiwi:asides-here:${room}`
const known = new Map<string, number | undefined>()

interface Part {
  from: number
  upTo: number
}
export type Parts = Readonly<Record<string, Part>>

const NONE: Parts = {}
const parts = new Map<string, Parts>()
const listeners = new Set<() => void>()

function stored(key: string): number | undefined {
  try {
    const kept = localStorage.getItem(key)
    return kept !== null && Number.isSafeInteger(Number(kept)) ? Number(kept) : undefined
  } catch {
    // Without storage the value lasts until the page reloads.
    return undefined
  }
}

function partOf(value: unknown): Part | undefined {
  if (typeof value !== "object" || value === null || !("from" in value) || !("upTo" in value)) return undefined
  const { from, upTo } = value
  return typeof from === "number" && typeof upTo === "number" && Number.isSafeInteger(from) && Number.isSafeInteger(upTo) ? { from, upTo } : undefined
}

function storedParts(room: string): Parts {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(hereKey(room)) ?? "null")
    if (typeof kept !== "object" || kept === null) return NONE
    return Object.fromEntries(
      Object.entries(kept).flatMap(([agent, value]) => {
        const part = partOf(value)
        return part ? [[agent, part]] : []
      })
    )
  } catch {
    // Without storage, or with something unreadable in it, the parts last until the page reloads.
    return NONE
  }
}

function valueOf(key: string): number | undefined {
  if (!known.has(key)) known.set(key, stored(key))
  return known.get(key)
}

function keep(key: string, at: number): void {
  known.set(key, at)
  try {
    localStorage.setItem(key, String(at))
  } catch {
    // Without storage the value lasts until the page reloads.
  }
  for (const l of listeners) l()
}

export const asidesFrom = (room: string): number | undefined => valueOf(splitKey(room))
export const togetherAt = (room: string): number => valueOf(togetherKey(room)) ?? 0

export function splitAsides(room: string): void {
  if (asidesFrom(room) === undefined) keep(splitKey(room), seenAt(seenIn(room), roomSeenKey(GENERAL_ROOM)))
}

export function readTogether(room: string, upTo: number): void {
  if (upTo > togetherAt(room)) keep(togetherKey(room), upTo)
}

export function partsHere(room: string): Parts {
  let now = parts.get(room)
  if (!now) parts.set(room, (now = storedParts(room)))
  return now
}

export function shownHere(room: string, agent: string, from: number, upTo: number): void {
  if (upTo < from) return
  const was = partsHere(room)[agent]
  const joins = was && from <= was.upTo + 1 && was.from <= upTo + 1
  const next = joins ? { from: Math.min(was.from, from), upTo: Math.max(was.upTo, upTo) } : { from, upTo }
  if (was?.from === next.from && was.upTo === next.upTo) return
  const all = { ...partsHere(room), [agent]: next }
  parts.set(room, all)
  try {
    localStorage.setItem(hereKey(room), JSON.stringify(all))
  } catch {
    // Without storage the parts last until the page reloads.
  }
  for (const l of listeners) l()
}

export function forgetAsides(room: string): void {
  parts.delete(room)
  for (const key of [splitKey(room), togetherKey(room), hereKey(room)]) {
    known.delete(key)
    try {
      localStorage.removeItem(key)
    } catch {
      // Without storage there is nothing on the disk to forget.
    }
  }
  for (const l of listeners) l()
}

function useKeptAt<T>(room: string, read: (room: string) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    () => read(room)
  )
}

export const useAsidesFrom = (room: string): number | undefined => useKeptAt(room, asidesFrom)
export const useTogetherAt = (room: string): number => useKeptAt(room, togetherAt)
export const usePartsHere = (room: string): Parts => useKeptAt(room, partsHere)
