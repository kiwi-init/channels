import type { RoleModel, RolePref } from "@kiwi/core/roles.ts"
import { roleModels, priorityOf } from "@kiwi/core/roles.ts"
import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"
import type { Clock } from "~/v2/agent-holds"

export interface Undoable {
  key: string
  was: string | null
  label: string
}

export interface UndoStore {
  note: (key: string, was: string | null, label: string) => void
  undo: () => Undoable | null
  drop: () => void
}

const realClock: Clock = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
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
    note: (key, was, label) => {
      const keep = open?.entry.key === key ? open.entry.was : was
      if (open) clock.clear(open.timer)
      const entry = { key, was: keep, label }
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

export const slotAt = (y: number, mids: readonly number[]): number => mids.filter((m) => y > m).length

export type Next = { kind: "agent"; name: string } | { kind: "spawn"; model: RoleModel }

export function nextFor(route: readonly string[], agents: readonly { name: string; free: boolean }[], pref: RolePref | null, base: SpawnHarness): Next {
  const free = route.find((name) => agents.some((a) => a.name === name && a.free))
  if (free) return { kind: "agent", name: free }
  const models = pref ? roleModels(pref) : []
  const best = models.length ? Math.min(...models.map(priorityOf)) : 1
  return { kind: "spawn", model: models.find((m) => priorityOf(m) === best) ?? { harness: base } }
}
