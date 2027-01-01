import { useSyncExternalStore } from "react"

import type { SendOptions } from "@kiwi/core/client.ts"
import type { JoinRequest, Member as RosterMember } from "@kiwi/core/membership.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import type { ChannelState, FoldBase } from "@kiwi/core/state.ts"
import type { ChannelLink } from "@kiwi/channel/channel-ops.ts"
import type { OlderHistory } from "@kiwi/channel/channel-store.ts"
import type { DocLine } from "@kiwi/channel/kept.ts"
import type { Channel, GoneChannel, HomeChannel, Held, SendExtras, Where } from "~/model"

export interface Run {
  code: string
  roomId: string
  me: string
  isOwner: boolean
  synced: boolean
  ch: ChannelLink
  state: ChannelState
  savedPlaces: FoldBase["olderPlaces"]
  messages: readonly Wire[]
  roster: readonly RosterMember[]
  requests: readonly JoinRequest[]
  send: (body: string, opts: SendOptions) => Promise<number>
  post: (where: Where, text: string, opts: SendExtras) => Promise<number>
  hold?: (where: Where, text: string, opts: SendExtras) => Held
  landsAt?: (where: Where, re: number, held: string | undefined) => Promise<number | undefined>
  retry: (key: number) => Promise<number>
  discard: (key: number) => Promise<void>
  takeBack: (id: string) => Promise<void>
  refreshRequests: () => Promise<void>
  refreshRoster: () => Promise<void>
  foldFrom: (messages: Wire[], base: FoldBase | null) => ChannelState
  older: OlderHistory
  keepDocLines: (thread: string, lines: readonly DocLine[], how?: "replace" | "add") => void
}

interface Opened {
  code: string
  channel: Channel
  run: Run | null
}

let current: Opened | null = null
const listeners = new Set<() => void>()
const homeListeners = new Set<() => void>()

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function publish(next: Opened | null): void {
  if (current === next) return
  current = next
  for (const l of listeners) l()
}

export function onRuns(l: () => void): () => void {
  listeners.add(l)
  homeListeners.add(l)
  return () => {
    listeners.delete(l)
    homeListeners.delete(l)
  }
}

export function closeOpened(code: string): void {
  if (current?.code === code) publish(null)
}

export const openedRun = (code: string): Run | null => (current?.code === code ? current.run : (home.get(code)?.run ?? null))

export const openedChannel = (code: string): Channel | null => (current?.code === code ? current.channel : null)

export function useOpened(): Opened | null {
  return useSyncExternalStore(subscribe, () => current)
}

const home = new Map<string, { channel: HomeChannel; run: Run }>()
let homeList: HomeChannel[] = []

export function publishHome(code: string, next: { channel: HomeChannel; run: Run } | null): void {
  if (next) home.set(code, next)
  else if (!home.delete(code)) return
  homeList = [...home.values()].map((h) => h.channel)
  for (const l of homeListeners) l()
}

export function runWhenOpened(code: string, ms: number): Promise<Run | null> {
  const now = openedRun(code)
  if (now) return Promise.resolve(now)
  return new Promise((resolve) => {
    const done = (run: Run | null) => {
      clearTimeout(timer)
      listeners.delete(check)
      homeListeners.delete(check)
      resolve(run)
    }
    const check = () => {
      const run = openedRun(code)
      if (run) done(run)
    }
    const timer = setTimeout(() => done(null), ms)
    listeners.add(check)
    homeListeners.add(check)
  })
}

export function landedIn(code: string, seq: number): Run | null {
  const run = openedRun(code)
  return run && (run.messages.at(-1)?.seq ?? 0) >= seq ? run : null
}

export function whenLanded(code: string, seq: number): Promise<Run> {
  return new Promise((resolve) => {
    const check = () => {
      const run = landedIn(code, seq)
      if (!run) return
      listeners.delete(check)
      homeListeners.delete(check)
      resolve(run)
    }
    listeners.add(check)
    homeListeners.add(check)
    check()
  })
}

export function whenLandedOrClosed(code: string, seq: number, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      listeners.delete(check)
      homeListeners.delete(check)
      resolve()
    }
    const check = () => {
      const run = openedRun(code)
      if (!run) queueMicrotask(() => openedRun(code) || done())
      else if (landedIn(code, seq)) done()
    }
    const timer = setTimeout(done, ms)
    listeners.add(check)
    homeListeners.add(check)
    check()
  })
}

export function useHome(): HomeChannel[] {
  return useSyncExternalStore(
    (l) => {
      homeListeners.add(l)
      return () => void homeListeners.delete(l)
    },
    () => homeList
  )
}

let gone: GoneChannel | null = null
const leaving = new Set<string>()
const goneListeners = new Set<() => void>()

export function leavingOnPurpose(code: string): void {
  leaving.add(code)
}

export function staying(code: string): void {
  leaving.delete(code)
}

export function clearGone(code: string): void {
  if (gone?.code !== code) return
  gone = null
  for (const l of goneListeners) l()
}

export function markGone(next: GoneChannel): void {
  if (leaving.has(next.code) || (gone?.code === next.code && gone.title === next.title && gone.why === next.why)) return
  gone = next
  for (const l of goneListeners) l()
}

export const goneNow = (): GoneChannel | null => gone

export function useGone(): GoneChannel | null {
  return useSyncExternalStore((l) => {
    goneListeners.add(l)
    return () => void goneListeners.delete(l)
  }, goneNow)
}
