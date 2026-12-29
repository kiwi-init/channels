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

function keep(room: string, from: number): void {
  known.set(room, from)
  try {
    localStorage.setItem(keyOf(room), String(from))
  } catch {
    // Without storage the value lasts until the page reloads.
  }
  for (const l of listeners) l()
}

export function settleAsides(room: string, split: boolean): void {
  const was = asidesFrom(room)
  if (split === (was !== undefined)) return
  const read = seenAt(seenIn(room), roomSeenKey(GENERAL_ROOM))
  if (was === undefined || read > was) keep(room, read)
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
