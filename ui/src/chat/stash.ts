import { useSyncExternalStore } from "react"

import { moveOver, ownKey } from "~/chat/box-key"
import { store } from "~/live/value"

export type Stashed = { text: string; at: number }
type Stashes = Readonly<Record<string, readonly Stashed[]>>

const KEY = "kiwi:stash"
const KEEP = 20
const SHOT = typeof location === "undefined" ? null : new URLSearchParams(location.search).get("shot")
export const STASH_SHOT = SHOT === "stash" || SHOT === "stash-open" ? SHOT : null

const MIN = 60_000
const DEMO: readonly Stashed[] = [
  { text: "@atlas is markdown lazy on the phone too, or only on desktop? asking before I sign off on T10", at: Date.now() - 20_000 },
  { text: "can we skip the mac signing until after the release? linux first", at: Date.now() - 12 * MIN },
  { text: "note: ask maya for the crash log from #112 before Friday", at: Date.now() - 26 * 60 * MIN },
]

const isStashed = (v: unknown): v is Stashed => typeof v === "object" && v !== null && "text" in v && "at" in v && typeof v.text === "string" && typeof v.at === "number"

function read(): Stashes {
  try {
    const got: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}")
    if (typeof got !== "object" || got === null) return {}
    const all: Stashes = Object.fromEntries(
      Object.entries(got).flatMap(([was, v]: [string, unknown]) => {
        const k = ownKey(was)
        const list = Array.isArray(v) ? v.filter(isStashed).slice(0, KEEP) : []
        return k !== null && list.length ? [[k, list]] : []
      })
    )
    if (Object.keys(got).some((key) => ownKey(key) !== key)) moveOver(localStorage, KEY, () => keep(all))
    return all
  } catch {
    // Storage can be off or hold junk: start with no stashes.
    return {}
  }
}

function keep(all: Stashes): boolean {
  if (STASH_SHOT) return true
  try {
    if (Object.keys(all).length) localStorage.setItem(KEY, JSON.stringify(all))
    else localStorage.removeItem(KEY)
    return true
  } catch {
    // Storage can be off or full: the stash lasts until the window reloads.
    return false
  }
}

const stashes = store<Stashes>(STASH_SHOT ? {} : read())
const NONE: readonly Stashed[] = []

function put(key: string, list: readonly Stashed[]): void {
  const next = { ...stashes.get() }
  if (list.length) next[key] = list.slice(0, KEEP)
  else delete next[key]
  stashes.set(next)
  keep(next)
}

export function forgetChannelStashes(code: string): void {
  const all = stashes.get()
  const next = Object.fromEntries(Object.entries(all).filter(([key]) => !key.startsWith(`${code}:`)))
  if (Object.keys(next).length === Object.keys(all).length) return
  stashes.set(next)
  keep(next)
}

export function stashText(key: string, text: string): void {
  put(key, [{ text, at: Date.now() }, ...(stashes.get()[key] ?? [])])
}

export function useStash(key: string) {
  const all = useSyncExternalStore(stashes.subscribe, stashes.get)
  const list = all[key] ?? (STASH_SHOT && key.includes(`"general"`) ? DEMO : NONE)
  return {
    list,
    add: (text: string) => put(key, [{ text, at: Date.now() }, ...list]),
    take: (i: number, swap?: string): Stashed | undefined => {
      const got = list[i]
      if (!got) return undefined
      const rest = list.filter((_, j) => j !== i)
      put(key, swap ? [{ text: swap, at: Date.now() }, ...rest] : rest)
      return got
    },
    drop: (i: number) =>
      put(
        key,
        list.filter((_, j) => j !== i)
      ),
  }
}
