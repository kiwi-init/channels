import { useSyncExternalStore } from "react"
import { roomSeenKey } from "@kiwi/app/rooms.ts"
import { asideKey, markSeenIn, seenAt, seenIn } from "@kiwi/app/threads.ts"
import { GENERAL_ROOM } from "@kiwi/core/protocol.ts"

const keyOf = (room: string): string => `kiwi:asides-from:${room}`
const known = new Map<string, number | undefined>()
const listeners = new Set<() => void>()

function stored(room: string): number | undefined {
  try {
    const kept = localStorage.getItem(keyOf(room))
    return kept !== null && Number.isSafeInteger(Number(kept)) ? Number(kept) : undefined
  } catch {
    // Without storage the value lasts until the page reloads.
    return undefined
  }
}

export function asidesFrom(room: string): number | undefined {
  if (!known.has(room)) known.set(room, stored(room))
  return known.get(room)
}

function keep(room: string, from: number): void {
  known.set(room, from)
  try {
    localStorage.setItem(keyOf(room), String(from))
  } catch {
    // Without storage the value lasts until the page reloads.
  }
  for (const l of listeners) l()
}

export function splitAsides(room: string): void {
  if (asidesFrom(room) === undefined) keep(room, seenAt(seenIn(room), roomSeenKey(GENERAL_ROOM)))
}

export function readTogether(room: string, upTo: number): void {
  const was = asidesFrom(room)
  if (was !== undefined && upTo > was) keep(room, upTo)
  markSeenIn(room, Object.fromEntries(Object.keys(seenIn(room)).flatMap((key) => (key.startsWith(asideKey("")) ? [[key, upTo]] : []))))
}

export function useAsidesFrom(room: string): number | undefined {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => void listeners.delete(l)
    },
    () => asidesFrom(room)
  )
}
