import "~/i18n/en/chat-later"
import { isOpenBox, ownKey } from "~/chat/box-key"
import { DRAFT, drafts, noteRestored } from "~/chat/drafts"
import { OLDER_DRAFTS, olderIn, olderPlaces, type OlderShelf, putOlder, tellLater, whenSaved } from "~/chat/older"
import { isLine, isWritten, linesNow, nameOf, park, showSavedLines, type Stashed } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import { keysHint } from "~/kit/keys"

type Take = (key: string, one: unknown) => string | null

const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

function retire(on: OlderShelf, name: string, was: string, gone: unknown): void {
  const all = olderIn(on, name)
  const value = all.get(was)
  const left = Array.isArray(value) ? value.filter((one) => !isSame(one, gone)) : isSame(value, gone) ? [] : value
  if (Array.isArray(left) && !left.length) all.delete(was)
  else all.set(was, left)
  putOlder(on, name, all)
}

function nameOwners(on: OlderShelf, name: string): void {
  const all = olderIn(on, name)
  const owned = [...all].flatMap(([was, value]): [string, unknown][] => {
    const key = ownKey(was)
    return key === null ? [] : [[key, value]]
  })
  if (owned.length && owned.length === all.size && owned.every(([key]) => all.has(key))) return
  try {
    putOlder(on, name, new Map(owned))
  } catch {
    // No room for the longer names: they are taken over from the old ones.
  }
}

function takeFrom(on: OlderShelf, name: string, take: Take): void {
  nameOwners(on, name)
  for (const [was, value] of olderIn(on, name)) {
    const key = ownKey(was)
    if (key === null || !isOpenBox(key)) continue
    for (const one of Array.isArray(value) ? value : [value]) {
      const unsaved = take(key, one)
      const isDone = () => retire(on, name, was, one)
      if (unsaved === null) isDone()
      else whenSaved(unsaved, isDone)
    }
  }
}

const isFree = (key: string): boolean => !drafts.isTouched(key) && !drafts.get(key)?.trim()

const unlessWritten = (key: string, id: string): string | null => (isWritten(key, id) ? null : nameOf(key, id))

function parkOlder(key: string, text: string, at: number, name: string): string | null {
  const id = `older-${name}-${text.length}`
  const line: Stashed = { id: linesNow(key).some((had) => had.id === id) ? crypto.randomUUID() : id, text, at }
  park(key, line, true)
  return unlessWritten(key, line.id)
}

const olderDraft =
  (order: { next: number }): Take =>
  (key, text) => {
    if (typeof text !== "string" || !text.trim()) return null
    const isThere = drafts.get(key) === text
    if (isThere || isFree(key)) {
      if (isThere ? drafts.isSaved(key) : drafts.takeIn(key, text, order.next++)) return null
      drafts.set(key, text)
      return DRAFT + key
    }
    const had = linesNow(key).find((line) => line.text === text)
    if (had) return unlessWritten(key, had.id)
    tellLater(t("chat.stash.older.draft", { keys: keysHint("S", true) }))
    return parkOlder(key, text, Date.now(), "draft")
  }

const olderLine: Take = (key, one) => {
  if (!isLine(one)) return null
  const had = linesNow(key).find((line) => line.text === one.text && line.at === one.at)
  return had ? unlessWritten(key, had.id) : parkOlder(key, one.text, one.at, String(one.at))
}

function takeAll(): void {
  drafts.showSaved()
  const order = { next: 1 }
  for (const [on, name] of olderPlaces()) if (on && typeof on.getItem(name) === "string") takeFrom(on, name, name === OLDER_DRAFTS ? olderDraft(order) : olderLine)
  showSavedLines()
  noteRestored()
}

export async function takeOver(): Promise<void> {
  if (!("locks" in navigator)) return takeAll()
  await navigator.locks.request("kiwi:older", takeAll)
}
