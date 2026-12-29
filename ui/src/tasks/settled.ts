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

const sameKeys = (a: Held, b: Now): boolean => a.size === b.size && [...a.keys()].every((key) => b.has(key))

export function useSettled(now: Now, arriving: Arriving, view?: Pick<Displayed, "displayed" | "missed">): { on: (key: string) => Seen; press: (key: string, send: Send) => boolean } {
  const [held, hold] = useState((): Held => (visible() ? now : new Map([...now.keys()].map((key) => [key, "unseen"]))))
  if (!sameKeys(held, now)) hold(new Map([...now].map(([key, on]) => [key, held.has(key) ? held.get(key) : arriving === "opened" && visible() ? on : "unseen"])))
  else if (view && [...view.missed].some((key) => held.has(key) && held.get(key) !== "unseen")) hold(new Map([...held].map(([key, on]) => [key, view.missed.has(key) ? "unseen" : on])))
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
  const off = [...now].every(([, on]) => on === undefined)
  const on = useCallback((key: string): Seen => (off ? undefined : held.get(key)), [held, off])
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
