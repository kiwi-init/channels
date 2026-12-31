import { AREA_FACT, BRIEF_FACT, isRoleName, ROLE_FACT, ROLE_NAMES, ROUTE_FACT } from "@kiwi/core/roles.ts"
import { realClock, type Clock } from "~/v2/agent-holds"

export interface Back {
  key: string
  was: string | null
  put?: string | null
}

export interface Undoable extends Back {
  label: string
  also?: Back[]
}

export const stillOurs = (entry: Undoable, now: (key: string) => string | null | undefined): Back[] => [entry, ...(entry.also ?? [])].filter(({ key, put }) => put === undefined || now(key) === put)

export interface UndoStore {
  note: (key: string, was: string | null, label: string, also?: Back[], put?: string | null) => void
  undo: () => Undoable | null
  drop: () => void
}

export function makeUndo(wait: number, changed: (shown: Undoable | null) => void, clock: Clock = realClock): UndoStore {
  let open: { entry: Undoable; timer: unknown } | null = null
  const close = () => {
    if (!open) return
    clock.clear(open.timer)
    open = null
    changed(null)
  }
  return {
    note: (key, was, label, also, put) => {
      const keep = open?.entry.key === key ? open.entry.was : was
      if (open) clock.clear(open.timer)
      const entry = { key, was: keep, label, ...(also?.length ? { also } : {}), ...(put === undefined ? {} : { put }) }
      open = { entry, timer: clock.set(close, wait) }
      changed(entry)
    },
    undo: () => {
      const entry = open?.entry ?? null
      close()
      return entry
    },
    drop: close,
  }
}

export const moved = <T>(list: readonly T[], from: number, to: number): T[] => {
  if (from === to || from < 0 || from >= list.length) return [...list]
  const next = [...list]
  const [item] = next.splice(from, 1)
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item as T)
  return next
}

export function customRoles(keys: Iterable<string>): string[] {
  const names = new Set<string>()
  for (const key of keys) {
    const prefix = [ROLE_FACT, ROUTE_FACT, AREA_FACT, BRIEF_FACT].find((p) => key.startsWith(p))
    const name = prefix ? key.slice(prefix.length) : null
    if (name && isRoleName(name) && !(ROLE_NAMES as readonly string[]).includes(name)) names.add(name)
  }
  return [...names].sort()
}
