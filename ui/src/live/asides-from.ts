import { useSyncExternalStore } from "react"
import { roomSeenKey } from "@kiwi/app/rooms.ts"
import { markSeenIn, seenAt, seenIn, TOGETHER_KEY } from "@kiwi/app/threads.ts"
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

const ownKey = (room: string): string => `kiwi:asides-own:${room}`
const own = new Set<string>()

function firstOwn(room: string): boolean {
  if (own.has(room)) return false
  own.add(room)
  try {
    if (localStorage.getItem(ownKey(room)) !== null) return false
    localStorage.setItem(ownKey(room), "1")
  } catch {
    // Without storage it lasts until the page reloads.
  }
  return true
}

export function splitAsides(room: string): void {
  if (asidesFrom(room) !== undefined) return
  firstOwn(room)
  const seen = seenIn(room)
  const from = seen[TOGETHER_KEY] ?? seenAt(seen, roomSeenKey(GENERAL_ROOM))
  keep(room, from)
  markSeenIn(room, { [TOGETHER_KEY]: from })
}

export function takeOver(room: string, readBefore: () => Record<string, number>): void {
  const from = asidesFrom(room)
  if (from !== undefined && firstOwn(room)) markSeenIn(room, { ...readBefore(), [TOGETHER_KEY]: from })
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
