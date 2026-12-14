import type { SpawnHarness } from "@kiwi/core/spawn-harnesses.ts"

export type Held = { kind: "stop" } | { kind: "switch"; to: SpawnHarness }

export interface Clock {
  set: (run: () => void, ms: number) => unknown
  clear: (timer: unknown) => void
}

export const realClock: Clock = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
}

type Commit = (name: string, held: Held) => void

export interface Holds {
  hold: (name: string, held: Held, commit: Commit) => void
  undo: (name: string) => boolean
  flush: () => void
}

export function makeHolds(wait: number, changed: (held: ReadonlyMap<string, Held>) => void, clock: Clock = realClock): Holds {
  const timers = new Map<string, { timer: unknown; held: Held; commit: Commit }>()
  const tell = () => changed(new Map([...timers].map(([name, { held }]) => [name, held])))
  const drop = (name: string): { held: Held; commit: Commit } | null => {
    const was = timers.get(name)
    if (!was) return null
    clock.clear(was.timer)
    timers.delete(name)
    return was
  }
  return {
    hold: (name, held, commit) => {
      drop(name)
      timers.set(name, {
        held,
        commit,
        timer: clock.set(() => {
          if (!drop(name)) return
          tell()
          commit(name, held)
        }, wait),
      })
      tell()
    },
    undo: (name) => {
      const was = drop(name)
      if (was) tell()
      return !!was
    },
    flush: () => {
      const all = [...timers.keys()].flatMap((name) => {
        const was = drop(name)
        return was ? [{ name, ...was }] : []
      })
      if (all.length) tell()
      for (const { name, held, commit } of all) commit(name, held)
    },
  }
}

export interface Starting {
  id: number
  role: string
  harness: SpawnHarness
  handle?: string
}

export const stillStarting = (starting: readonly Starting[], joined: ReadonlySet<string>): Starting[] => starting.filter((s) => !(s.handle && joined.has(s.handle)))
