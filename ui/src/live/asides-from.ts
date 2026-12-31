import { useSyncExternalStore } from "react"
import { roomSeenKey } from "@kiwi/app/rooms.ts"
import { seenAt, seenIn } from "@kiwi/app/threads.ts"
import { GENERAL_ROOM } from "@kiwi/core/protocol.ts"

const splitKey = (room: string): string => `kiwi:asides-from:${room}`
const togetherKey = (room: string): string => `kiwi:asides-together:${room}`
const known = new Map<string, number | undefined>()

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

const NONE_SHOWN: ReadonlySet<number> = new Set()
const shown = new Map<string, ReadonlySet<number>>()
export const shownHere = (room: string): ReadonlySet<number> => shown.get(room) ?? NONE_SHOWN

export function noteShown(room: string, posts: readonly number[]): void {
  const was = shownHere(room)
  if (posts.every((seq) => was.has(seq))) return
  shown.set(room, new Set([...was, ...posts]))
  for (const l of listeners) l()
}

export function forgetAsides(room: string): void {
  shown.delete(room)
  for (const key of [splitKey(room), togetherKey(room)]) {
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
export const useShownHere = (room: string): ReadonlySet<number> => useKeptAt(room, shownHere)
export const useTogetherAt = (room: string): number => useKeptAt(room, togetherAt)
