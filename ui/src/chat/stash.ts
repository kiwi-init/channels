import { useSyncExternalStore } from "react"

import { isOpenBox } from "~/chat/box-key"
import { noteSaved } from "~/chat/older"
import { entriesUnder, storage } from "~/live/unsent-shelf"
import { store } from "~/live/value"

export type Stashed = { id: string; text: string; at: number }
type Stashes = Readonly<Record<string, readonly Stashed[]>>

const LINE = "kiwi:stash:"
const KEEP = 20
const SHOT = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("shot")
export const STASH_SHOT = SHOT === "stash" || SHOT === "stash-open" ? SHOT : null

const NONE: readonly Stashed[] = []
let demo = NONE
export const showDemoLines = (lines: readonly Stashed[]): void => void (demo = lines)

export const isLine = (v: unknown): v is Omit<Stashed, "id"> => typeof v === "object" && v !== null && "text" in v && "at" in v && typeof v.text === "string" && typeof v.at === "number"

const disk = (): Storage | null => (STASH_SHOT ? null : storage())
const onlyHere = new Set<string>()

const newestFirst = (list: readonly Stashed[]): Stashed[] => [...list].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))

function lineIn(id: string, saved: string): Stashed[] {
  try {
    const got: unknown = JSON.parse(saved)
    return isLine(got) ? [{ id, text: got.text, at: got.at }] : []
  } catch {
    // Junk in storage is no line.
    return []
  }
}

function read(): Stashes {
  const on = disk()
  const all: Record<string, Stashed[]> = {}
  for (const name of entriesUnder(on, LINE)) {
    const at = name.lastIndexOf("\n")
    const key = name.slice(LINE.length, at)
    all[key] = newestFirst([...(all[key] ?? []), ...lineIn(name.slice(at + 1), on?.getItem(name) ?? "")])
  }
  return all
}

function start(): Stashes {
  try {
    return read()
  } catch {
    // Storage can be off: start with no stashes.
    return {}
  }
}

const stashes = store<Stashes>(start())

const shown = (key: string): readonly Stashed[] => stashes.get()[key] ?? (STASH_SHOT && key.includes(`"general"`) ? demo : NONE)

export function linesNow(key: string): readonly Stashed[] {
  try {
    if (!disk()) return shown(key)
    return newestFirst([...shown(key).filter(({ id }) => onlyHere.has(id)), ...(read()[key] ?? [])])
  } catch {
    // Not readable now: go on from the lines this window has.
    return shown(key)
  }
}

const show = (key: string, list: readonly Stashed[]): void => stashes.set({ ...stashes.get(), [key]: list })

export const showSavedLines = (): void => {
  for (const key of new Set([...Object.keys(stashes.get()), ...Object.keys(start())])) show(key, linesNow(key))
}

export const nameOf = (key: string, id: string): string => `${LINE}${key}\n${id}`

export const isWritten = (key: string, id: string): boolean => {
  try {
    return typeof disk()?.getItem(nameOf(key, id)) === "string"
  } catch {
    // Not readable: nothing proves that it is there.
    return false
  }
}

function save(key: string, { id, text, at }: Stashed): boolean {
  if (!isOpenBox(key)) return false
  const on = disk()
  if (!on) return true
  const line = JSON.stringify({ text, at })
  try {
    on.setItem(nameOf(key, id), line)
    if (on.getItem(nameOf(key, id)) !== line) return false
  } catch {
    // Full or off: the caller hears that it isn't kept.
    return false
  }
  onlyHere.delete(id)
  noteSaved(nameOf(key, id))
  return true
}

function drop(key: string, id: string): void {
  onlyHere.delete(id)
  const on = disk()
  if (!on) return
  try {
    on.removeItem(nameOf(key, id))
  } catch {
    // Storage is off: nothing of it is on the disk.
  }
  noteSaved(nameOf(key, id))
}

export function park(key: string, line: Stashed, evenUnsaved = false): boolean {
  const isSaved = save(key, line)
  if (!isSaved && !evenUnsaved) return false
  if (!isSaved) onlyHere.add(line.id)
  const rest = linesNow(key).filter(({ id }) => id !== line.id)
  for (const one of rest) if (onlyHere.has(one.id)) save(key, one)
  show(key, newestFirst([line, ...rest]))
  return isSaved
}

const lineOf = (key: string, text: string): Stashed => ({ id: crypto.randomUUID(), text, at: Math.max(Date.now(), (linesNow(key)[0]?.at ?? 0) + 1) })

function dropOldest(key: string): void {
  const list = linesNow(key)
  const oldest = list.length > KEEP ? list.at(-1) : undefined
  if (!oldest) return
  drop(key, oldest.id)
  show(key, list.slice(0, -1))
}

export function forgetStashes(mine: (key: string) => boolean = () => true): void {
  for (const [key, list] of [...Object.entries(stashes.get()), ...Object.entries(start())]) if (mine(key)) for (const { id } of list) drop(key, id)
  stashes.set(Object.fromEntries(Object.entries(stashes.get()).filter(([key]) => !mine(key))))
}

export function stashText(key: string, text: string): void {
  if (park(key, lineOf(key, text), true)) dropOldest(key)
}

export function stashReturned(key: string, text: string): (() => void) | null {
  if (linesNow(key).length >= KEEP) return null
  const line = lineOf(key, text)
  return park(key, line) ? () => dropLine(key, line.id) : null
}

export function dropLine(key: string, id: string): void {
  drop(key, id)
  show(
    key,
    linesNow(key).filter((line) => line.id !== id)
  )
}

export function useStash(key: string) {
  useSyncExternalStore(stashes.subscribe, stashes.get)
  return {
    list: shown(key),
    add: (text: string): boolean => {
      const isSaved = park(key, lineOf(key, text))
      if (isSaved) dropOldest(key)
      return isSaved && linesNow(key).some((line) => line.text === text)
    },
    swap: (text: string): boolean => park(key, lineOf(key, text)),
    find: (id: string): Stashed | undefined => {
      const list = linesNow(key)
      show(key, list)
      return list.find((line) => line.id === id)
    },
    drop: (id: string): void => dropLine(key, id),
  }
}
