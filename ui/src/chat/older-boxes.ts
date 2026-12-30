import "~/i18n/en/chat-later"
import { noteUnkept, ownKey } from "~/chat/box-key"
import { drafts, noteRestored } from "~/chat/drafts"
import { OLDER_DRAFTS, OLDER_STASH, sessionShelf } from "~/chat/older"
import { isLine, linesNow, park, showSavedLines, type Stashed } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import { keysHint } from "~/kit/keys"
import { announce } from "~/kit/toasts"
import { storage } from "~/live/unsent-shelf"

type Shelf = Pick<Storage, "getItem" | "setItem" | "removeItem">
type Take = { save: (key: string, value: unknown) => unknown; showUnsaved: (key: string, value: unknown) => void }

function allIn(on: Shelf, name: string): Map<string, unknown> {
  try {
    const got: unknown = JSON.parse(on.getItem(name) ?? "{}")
    return new Map(typeof got === "object" && got !== null ? Object.entries(got) : [])
  } catch {
    // Junk is nothing anybody left.
    return new Map()
  }
}

function put(on: Shelf, name: string, was: string, value: unknown): void {
  const all = allIn(on, name)
  if (value === undefined) all.delete(was)
  else all.set(was, value)
  if (all.size) on.setItem(name, JSON.stringify(Object.fromEntries(all)))
  else on.removeItem(name)
}

function takeFrom(on: Shelf, name: string, isForgotten: (key: string) => boolean, take: Take): void {
  for (const was of allIn(on, name).keys()) {
    const value = allIn(on, name).get(was)
    const key = ownKey(was)
    const isGone = key === null || isForgotten(was) || isForgotten(key)
    const left = isGone ? undefined : take.save(key, value)
    put(on, name, was, undefined)
    if (isGone || left === undefined) continue
    const still = take.save(key, left)
    if (still === undefined) continue
    if (key === was) put(on, name, was, still)
    take.showUnsaved(key, still)
    noteUnkept()
  }
  if (!allIn(on, name).size) on.removeItem(name)
}

const isFree = (key: string): boolean => !drafts.isTouched(key) && !drafts.get(key)?.trim()

const lineOf = (text: string): Stashed => ({ id: crypto.randomUUID(), text, at: Date.now() })

function intoStash(key: string, text: string, evenUnsaved = false): boolean {
  if (linesNow(key).some((line) => line.text === text)) return true
  const isSaved = park(key, lineOf(text), evenUnsaved)
  if (isSaved || evenUnsaved) announce(t("chat.stash.older.draft", { keys: keysHint("S", true) }))
  return isSaved
}

const olderDrafts = (order: { next: number }): Take => ({
  save: (key, text) => {
    if (typeof text !== "string" || !text.trim() || drafts.get(key) === text) return undefined
    return (isFree(key) ? drafts.takeIn(key, text, order.next++) : intoStash(key, text)) ? undefined : text
  },
  showUnsaved: (key, text) => {
    if (typeof text !== "string") return
    if (isFree(key)) drafts.set(key, text)
    else intoStash(key, text, true)
  },
})

const linesIn = (list: unknown): Omit<Stashed, "id">[] => (Array.isArray(list) ? list.filter(isLine) : [])

const isIn = (key: string, { text, at }: Omit<Stashed, "id">): boolean => linesNow(key).some((line) => line.text === text && line.at === at)

const olderStash: Take = {
  save: (key, list) => {
    const left = linesIn(list).filter((line) => !isIn(key, line) && !park(key, { id: crypto.randomUUID(), text: line.text, at: line.at }))
    return left.length ? left : undefined
  },
  showUnsaved: (key, list) => {
    for (const { text, at } of linesIn(list)) park(key, { id: crypto.randomUUID(), text, at }, true)
  },
}

export function takeOver(isForgotten: (key: string) => boolean): void {
  drafts.showSaved()
  const on = storage()
  const session = sessionShelf()
  const order = { next: 1 }
  if (on) takeFrom(on, OLDER_DRAFTS, isForgotten, olderDrafts(order))
  if (session) takeFrom(session, OLDER_DRAFTS, isForgotten, olderDrafts(order))
  if (on) takeFrom(on, OLDER_STASH, isForgotten, olderStash)
  showSavedLines()
  noteRestored()
}
