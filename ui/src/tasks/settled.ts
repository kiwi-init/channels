import type { OnScreen } from "@kiwi/channel/task-actions.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { Task } from "~/model"

export const SETTLE_MS = 1000

type Now = ReadonlyMap<string, OnScreen | undefined>
type Send = (on: OnScreen | undefined) => boolean

export function useSettled(now: Now): { on: (key: string) => OnScreen | undefined; press: (key: string, send: Send) => boolean } {
  const mark = JSON.stringify([...now])
  const [last, keep] = useState({ mark, now })
  if (last.mark !== mark) keep({ mark, now })
  const latest = last.mark === mark ? last.now : now
  const [held, hold] = useState(latest)
  if ([...latest.keys()].some((key) => !held.has(key))) hold(new Map([...latest, ...held]))
  const newest = useRef(latest)
  useEffect(() => {
    newest.current = latest
    if (held === latest) return
    const timer = setTimeout(() => hold(latest), SETTLE_MS)
    return () => clearTimeout(timer)
  }, [held, latest])
  const on = useCallback((key: string) => held.get(key), [held])
  const press = useCallback(
    (key: string, send: Send) => {
      if (send(on(key))) return true
      hold(newest.current)
      return false
    },
    [on]
  )
  return { on, press }
}

export interface Shown {
  on: OnScreen | undefined
  press: (send: Send) => boolean
}

export function useShown(code: string, task: Pick<Task, "id" | "onScreen"> | undefined): Shown {
  const key = `${code}/${task?.id ?? ""}`
  const { on, press } = useSettled(new Map([[key, task?.onScreen]]))
  return useMemo(() => ({ on: on(key), press: (send) => press(key, send) }), [key, on, press])
}
