import { useSyncExternalStore } from "react"

import { openedRun, whenLandedOrClosed } from "~/live/store"
import { heldKey } from "~/v2/held"

let answering: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()

function show(next: ReadonlySet<string>): void {
  answering = next
  for (const l of listeners) l()
}

function settled(code: string, id: string): boolean {
  const run = openedRun(code)
  const ask = Number(id)
  return !!run && !run.state.openAsks.some((a) => a.seq === ask) && run.messages.some((m) => m.seq === ask)
}

export async function answerOnce(code: string, id: string, send: () => Promise<number | void>): Promise<boolean> {
  const key = heldKey(code, id)
  if (answering.has(key) || settled(code, id)) return false
  show(new Set([...answering, key]))
  const free = () => show(new Set([...answering].filter((k) => k !== key)))
  try {
    const seq = await send()
    if (typeof seq === "number") void whenLandedOrClosed(code, seq).finally(free)
    else free()
    return true
  } catch (err) {
    free()
    throw err
  }
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

const now = (): ReadonlySet<string> => answering

export const useAnswering = (): ReadonlySet<string> => useSyncExternalStore(subscribe, now, now)
