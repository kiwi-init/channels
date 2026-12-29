import type { OnScreen } from "@kiwi/channel/task-actions.ts"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import { SETTLE_MS } from "~/kit/hold"
import type { Seen } from "~/model"
import type { Displayed } from "~/tasks/displayed"

type Now = ReadonlyMap<string, OnScreen | undefined>
type Held = ReadonlyMap<string, Seen>
type Send = (on: Seen) => boolean

function onVisible(changed: () => void): () => void {
  document.addEventListener("visibilitychange", changed)
  return () => document.removeEventListener("visibilitychange", changed)
}

const visible = (): boolean => typeof document === "undefined" || document.visibilityState === "visible"

type Arriving = "opened" | "unseen"

const markOf = (on: Seen): string => JSON.stringify(on ?? null)

const sameHeld = (a: Held, b: Held): boolean => a.size === b.size && [...b].every(([key, on]) => a.has(key) && a.get(key) === on)

export function useSettled(now: Now, arriving: Arriving, view?: Pick<Displayed, "displayed" | "missed">): { on: (key: string) => Seen; press: (key: string, send: Send) => boolean } {
  const [held, hold] = useState((): Held => (visible() ? now : new Map([...now.keys()].map((key) => [key, "unseen"]))))
  const keeps = (key: string, on: OnScreen | undefined): Seen => {
    if (on === undefined) return undefined
    if (view?.missed.has(key)) return "unseen"
    if (held.has(key)) return held.get(key) ?? "unseen"
    return arriving === "opened" && visible() ? on : "unseen"
  }
  const kept: Held = new Map([...now].map(([key, on]) => [key, keeps(key, on)]))
  if (!sameHeld(held, kept)) hold(kept)
  const shown = useSyncExternalStore(onVisible, visible, () => true)
  const newest = useRef(now)
  const waits = useRef(new Map<string, { mark: string; timer: ReturnType<typeof setTimeout> }>())
  const take = useCallback((key: string) => hold((was) => (was.has(key) && newest.current.has(key) ? new Map(was).set(key, newest.current.get(key)) : was)), [])
  useEffect(() => {
    newest.current = now
    const stop = (key: string) => {
      clearTimeout(waits.current.get(key)?.timer)
      waits.current.delete(key)
    }
    const seen = (key: string) => shown && now.has(key) && (!view || view.displayed.has(key))
    for (const key of [...waits.current.keys()]) if (!seen(key)) stop(key)
    for (const [key, on] of now) {
      if (!seen(key)) continue
      const mark = markOf(on)
      if (waits.current.get(key)?.mark === mark) continue
      stop(key)
      if (mark === markOf(held.get(key))) continue
      const timer = setTimeout(() => {
        waits.current.delete(key)
        take(key)
      }, SETTLE_MS)
      waits.current.set(key, { mark, timer })
    }
  })
  useEffect(() => {
    const open = waits.current
    return () => {
      for (const { timer } of open.values()) clearTimeout(timer)
      open.clear()
    }
  }, [])
  const on = useCallback((key: string): Seen => held.get(key), [held])
  const press = useCallback(
    (key: string, send: Send) => {
      if (send(on(key))) return true
      if (visible()) take(key)
      return false
    },
    [on, take]
  )
  return { on, press }
}

export interface Live {
  on: Seen
  press: (send: Send) => boolean
}

export function useShown(code: string, id: number, now: OnScreen | undefined): Live {
  const key = `${code}/${id}`
  const { on, press } = useSettled(new Map([[key, now]]), "opened")
  return useMemo(() => ({ on: on(key), press: (send) => press(key, send) }), [key, on, press])
}
