import { useSyncExternalStore } from "react"

import { t } from "~/i18n/i18n"
import { announce } from "~/kit/toasts"
import { landedIn, onRuns, openedRun, whenLandedOrClosed } from "~/live/store"
import { answerTaken, type Answered } from "~/tasks/drafts"
import { heldKey } from "~/v2/held"

export const waits = { land: 30_000 }

let answering: ReadonlySet<string> = new Set()
const taken = new Map<string, { code: string; id: string; seq: number; sent: Answered }>()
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

function prune(): void {
  for (const [key, { code, id, seq, sent }] of taken) {
    if (!landedIn(code, seq)) continue
    taken.delete(key)
    answerTaken(code, id, sent)
  }
}

onRuns(prune)

export function forgetAnswers(code: string): void {
  for (const [key, answer] of taken) if (answer.code === code) taken.delete(key)
}

export const answersTaken = (): number => taken.size

async function once(code: string, id: string, key: string, sent: Answered, send: () => Promise<number | void>): Promise<boolean> {
  if (answering.has(key)) return false
  if (taken.has(key)) {
    announce(t("live.answer.on.its.way"))
    return false
  }
  show(new Set([...answering, key]))
  const free = () => show(new Set([...answering].filter((k) => k !== key)))
  try {
    const seq = await send()
    if (typeof seq === "number") {
      taken.set(key, { code, id, seq, sent })
      prune()
      void whenLandedOrClosed(code, seq, waits.land).finally(free)
    } else {
      answerTaken(code, id, sent)
      free()
    }
    return true
  } catch (err) {
    free()
    throw err
  }
}

export async function answerOnce(code: string, id: string, sent: Answered, send: () => Promise<number | void>): Promise<boolean> {
  return !settled(code, id) && (await once(code, id, heldKey(code, id), sent, send))
}

export const overruleOnce = (code: string, id: string, text: string, send: () => Promise<number>): Promise<boolean> => once(code, id, heldKey(code, `overrule:${id}`), { overrule: text }, send)

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

const now = (): ReadonlySet<string> => answering

export const useAnswering = (): ReadonlySet<string> => useSyncExternalStore(subscribe, now, now)
