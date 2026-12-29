import { useCallback, useSyncExternalStore } from "react"

import type { AgentDoing } from "@kiwi/core/agent-session.ts"

import { useActions } from "~/nav"

export type DoingNow = ReadonlyMap<string, AgentDoing> | null | undefined
type Ask = (code: string) => Promise<AgentDoing[] | null>

const BUSY_MS = 1_500
const REST_MS = 4_000
const NOT_HERE_MS = 20_000
const FIRST_MS = 1_000

interface Watch {
  value: DoingNow
  said: string
  asks: number
  listeners: Set<() => void>
  stop: () => void
}

const watches = new Map<string, Watch>()

const hidden = (): boolean => typeof document !== "undefined" && document.hidden

function tell(w: Watch, rows: AgentDoing[] | null): void {
  const said = JSON.stringify(rows)
  if (w.said === said) return
  w.said = said
  w.value = rows && new Map(rows.map((r) => [r.agent, r]))
  for (const l of w.listeners) l()
}

function start(code: string, w: Watch, ask: Ask): () => void {
  let live = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = setTimeout(() => w.value === undefined && tell(w, null), FIRST_MS)
  const look = async () => {
    clearTimeout(timer)
    if (!live || hidden()) return
    const mine = ++w.asks
    let rows: AgentDoing[] | null = null
    try {
      rows = await ask(code)
    } catch {
      // No daemon answers, or one from before sessions: the list falls back to what the channel says.
    }
    if (!live || mine !== w.asks) return
    tell(w, rows)
    if (!hidden()) timer = setTimeout(look, rows ? (rows.some((r) => r.working) ? BUSY_MS : REST_MS) : NOT_HERE_MS)
  }
  const back = () => {
    if (hidden()) clearTimeout(timer)
    else void look()
  }
  void look()
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", back)
  return () => {
    live = false
    clearTimeout(timer)
    clearTimeout(late)
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", back)
  }
}

function watchDoing(code: string, ask: Ask, listener: () => void): () => void {
  let w = watches.get(code)
  if (!w) {
    w = { value: undefined, said: "", asks: 0, listeners: new Set(), stop: () => {} }
    watches.set(code, w)
  }
  const watch = w
  watch.listeners.add(listener)
  if (watch.listeners.size === 1) watch.stop = start(code, watch, ask)
  return () => {
    watch.listeners.delete(listener)
    if (watch.listeners.size) return
    watch.stop()
    watches.delete(code)
  }
}

const doingIn = (code: string): DoingNow => watches.get(code)?.value

export function useDoingNow(code: string): DoingNow {
  const ask = useActions().agentsDoing
  const subscribe = useCallback((l: () => void) => watchDoing(code, ask, l), [code, ask])
  const get = () => doingIn(code)
  return useSyncExternalStore(subscribe, get, get)
}
