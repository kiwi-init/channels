import { useSyncExternalStore } from "react"

import type { Message } from "~/model"

export interface Wanted {
  readonly code: string
  readonly seq: number
  readonly told?: true
}

export interface WantedTask {
  readonly code: string
  readonly task: number
}

export type Found = { kind: "none" } | { kind: "waiting" } | { kind: "older" } | { kind: "missing" } | { kind: "found"; m: Message }

let wanted: Wanted | null = null
let wantedTask: WantedTask | null = null
const listeners = new Set<() => void>()

const changed = (): void => {
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function openMessage(code: string, seq: number, told?: true): void {
  wanted = { code, seq, ...(told ? { told } : {}) }
  changed()
}

export function openTask(code: string, task: number): void {
  wantedTask = { code, task }
  changed()
}

export function dropTask(was: WantedTask): void {
  if (wantedTask !== was) return
  wantedTask = null
  changed()
}

export const useWantedTask = (): WantedTask | null => useSyncExternalStore(subscribe, () => wantedTask)

export function openFromNote(code: string, seq: number, showChannel: (code: string) => void): void {
  showChannel(code)
  openMessage(code, seq)
}

export const wantedNow = (): Wanted | null => wanted

export function dropMessage(was: Wanted): void {
  if (wanted !== was) return
  wanted = null
  changed()
}

export const useWantedMessage = (): Wanted | null => useSyncExternalStore(subscribe, () => wanted)

export function findWanted(want: Wanted | null, code: string, messages: readonly Message[], since?: number): Found {
  if (!want || want.code !== code) return { kind: "none" }
  if (since !== undefined && want.seq > 0 && want.seq < since) return { kind: "older" }
  const m = messages.find((x) => x.seq === want.seq)
  if (m) return { kind: "found", m }
  return messages.some((x) => x.seq > want.seq) ? { kind: "missing" } : { kind: "waiting" }
}

export function findWantedTask(want: WantedTask | null, code: string, tasks: readonly { id: number }[], loading: boolean): "none" | "waiting" | "found" | "missing" {
  if (!want || want.code !== code) return "none"
  if (tasks.some((k) => k.id === want.task)) return "found"
  return loading ? "waiting" : "missing"
}

export function specOfWanted(want: Wanted | null, code: string, target: Pick<Message, "inThread" | "specLine"> | null, hasSpec: (seq: number) => boolean): number | undefined {
  if (want?.code === code && hasSpec(want.seq)) return want.seq
  return target?.specLine && target.inThread !== undefined && hasSpec(target.inThread) ? target.inThread : undefined
}
