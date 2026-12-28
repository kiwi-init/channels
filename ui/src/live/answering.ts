import { useSyncExternalStore } from "react"

import { openedRun, whenLandedOrClosed } from "~/live/store"
import { heldKey } from "~/v2/held"

let answering: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()

function show(next: ReadonlySet<string>): void {
  answering = next
  for (const l of listeners) l()
}

function answeredByYou(code: string, id: string): boolean {
  const run = openedRun(code)
  const ask = Number(id)
  return !!run && !run.state.openAsks.some((a) => a.seq === ask) && run.messages.some((m) => m.from === run.me && m.re?.includes(ask))
}

async function once(code: string, key: string, send: () => Promise<number | void>): Promise<void> {
  if (answering.has(key)) return
  show(new Set([...answering, key]))
  try {
    const seq = await send()
    if (typeof seq === "number") await whenLandedOrClosed(code, seq)
  } finally {
    show(new Set([...answering].filter((k) => k !== key)))
  }
}

export async function answerOnce(code: string, id: string, send: () => Promise<number | void>): Promise<void> {
  if (!answeredByYou(code, id)) await once(code, heldKey(code, id), send)
}

export const overruleOnce = (code: string, id: string, send: () => Promise<number>): Promise<void> => once(code, heldKey(code, `overrule:${id}`), send)

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

const now = (): ReadonlySet<string> => answering

export const useAnswering = (): ReadonlySet<string> => useSyncExternalStore(subscribe, now, now)
