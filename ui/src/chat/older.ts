import { storage } from "~/live/unsent-shelf"

export const OLDER_DRAFTS = "kiwi:drafts"
export const OLDER_STASH = "kiwi:stash"

export type OlderShelf = Pick<Storage, "getItem" | "setItem" | "removeItem">

const waiting = new Map<string, () => void>()
let notice: string | null = null

export const whenSaved = (name: string, retire: () => void): void => void waiting.set(name, retire)

export function noteSaved(name: string): void {
  waiting.get(name)?.()
  waiting.delete(name)
}

export const tellLater = (words: string): void => void (notice = words)

export function takeNotice(): string | null {
  const words = notice
  notice = null
  return words
}

function sessionShelf(): Storage | null {
  try {
    return sessionStorage
  } catch {
    // No session storage: nothing older is in it.
    return null
  }
}

export const olderPlaces = (): [OlderShelf | null, string][] => [
  [storage(), OLDER_DRAFTS],
  [sessionShelf(), OLDER_DRAFTS],
  [storage(), OLDER_STASH],
]

export function olderIn(on: OlderShelf, name: string): Map<string, unknown> {
  try {
    const got: unknown = JSON.parse(on.getItem(name) ?? "{}")
    return new Map(typeof got === "object" && got !== null ? Object.entries(got) : [])
  } catch {
    // Junk is nothing anybody left.
    return new Map()
  }
}

export function putOlder(on: OlderShelf, name: string, all: ReadonlyMap<string, unknown>): void {
  if (all.size) on.setItem(name, JSON.stringify(Object.fromEntries(all)))
  else on.removeItem(name)
}

export function dropOlder(mine: (key: string) => boolean): void {
  for (const [on, name] of olderPlaces())
    try {
      if (on && typeof on.getItem(name) === "string") putOlder(on, name, new Map([...olderIn(on, name)].filter(([key]) => !mine(key))))
    } catch {
      // It won't take even the rest: nobody who comes after may find these words, so all of it goes.
      on?.removeItem(name)
    }
}

export async function takeOlder(): Promise<void> {
  try {
    if (!olderPlaces().some(([on, name]) => typeof on?.getItem(name) === "string")) return
    const { takeOver } = await import("~/chat/older-boxes")
    await takeOver()
  } catch {
    // Not readable now, or the part that reads it didn't load: what the older app saved stays for the next start.
  }
}
