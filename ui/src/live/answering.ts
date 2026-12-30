import { useSyncExternalStore } from "react"

import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { onRuns, openedRun, whenLandedOrClosed } from "~/live/store"
import { heldKey } from "~/v2/held"

export const waits = { land: 30_000 }

let answering: ReadonlySet<string> = new Set()
const taken = new Map<string, { code: string; seq: number }>()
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

function prune(): void {
  for (const [key, { code, seq }] of taken) if ((openedRun(code)?.messages.at(-1)?.seq ?? 0) >= seq) taken.delete(key)
}

onRuns(prune)

export function forgetAnswers(code: string): void {
  for (const [key, answer] of taken) if (answer.code === code) taken.delete(key)
}

export const answersTaken = (): number => taken.size

export async function answerOnce(code: string, id: string, send: () => Promise<number | void>): Promise<void> {
  const key = heldKey(code, id)
  if (answering.has(key) || answeredByYou(code, id)) return
  if (taken.has(key)) return announce(t("live.answer.on.its.way"))
  show(new Set([...answering, key]))
  try {
    const seq = await send()
    if (typeof seq === "number") {
      taken.set(key, { code, seq })
      prune()
      await whenLandedOrClosed(code, seq, waits.land)
    }
  } finally {
    show(new Set([...answering].filter((k) => k !== key)))
  }
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

const now = (): ReadonlySet<string> => answering

export const useAnswering = (): ReadonlySet<string> => useSyncExternalStore(subscribe, now, now)
