import { useSyncExternalStore } from "react"
import { roomSeenKey } from "@kiwi/app/rooms.ts"
import { seenAt, seenIn } from "@kiwi/app/threads.ts"
import type { Reader } from "@kiwi/channel/reader.ts"
import { GENERAL_ROOM } from "@kiwi/core/protocol.ts"

const splitKey = (reader: Reader): string => `kiwi:asides-from:${reader}`
const togetherKey = (reader: Reader): string => `kiwi:asides-together:${reader}`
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

export const asidesFrom = (reader: Reader): number | undefined => valueOf(splitKey(reader))
export const togetherAt = (reader: Reader): number => valueOf(togetherKey(reader)) ?? 0

export function splitAsides(reader: Reader): void {
  if (asidesFrom(reader) === undefined) keep(splitKey(reader), seenAt(seenIn(reader), roomSeenKey(GENERAL_ROOM)))
}

export function readTogether(reader: Reader, upTo: number): void {
  if (upTo > togetherAt(reader)) keep(togetherKey(reader), upTo)
}

const NONE_SHOWN: ReadonlySet<number> = new Set()
const shown = new Map<Reader, ReadonlySet<number>>()
export const shownHere = (reader: Reader): ReadonlySet<number> => shown.get(reader) ?? NONE_SHOWN

export function noteShown(reader: Reader, posts: readonly number[]): void {
  const was = shownHere(reader)
  if (posts.every((seq) => was.has(seq))) return
  shown.set(reader, new Set([...was, ...posts]))
  for (const l of listeners) l()
}

export function forgetAsides(reader: Reader): void {
  shown.delete(reader)
  for (const key of [splitKey(reader), togetherKey(reader)]) {
    known.delete(key)
    try {
      localStorage.removeItem(key)
    } catch {
      // Without storage there is nothing on the disk to forget.
    }
  }
  for (const l of listeners) l()
}

function useKeptAt<T>(reader: Reader, read: (reader: Reader) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    () => read(reader)
  )
}

export const useAsidesFrom = (reader: Reader): number | undefined => useKeptAt(reader, asidesFrom)
export const useShownHere = (reader: Reader): ReadonlySet<number> => useKeptAt(reader, shownHere)
export const useTogetherAt = (reader: Reader): number => useKeptAt(reader, togetherAt)
