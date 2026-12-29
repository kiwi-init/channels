import { useSyncExternalStore } from "react"
import { roomSeenKey } from "@kiwi/app/rooms.ts"
import { seenAt, seenIn } from "@kiwi/app/threads.ts"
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

function keep(room: string, from: number | undefined): void {
  known.set(room, from)
  try {
    if (from === undefined) localStorage.removeItem(keyOf(room))
    else localStorage.setItem(keyOf(room), String(from))
  } catch {
    // Without storage the value lasts until the page reloads.
  }
  for (const l of listeners) l()
}

export function settleAsides(room: string, apart: boolean): void {
  const was = asidesFrom(room)
  if (apart && was === undefined) keep(room, seenAt(seenIn(room), roomSeenKey(GENERAL_ROOM)))
  if (!apart && was !== undefined) keep(room, undefined)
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
