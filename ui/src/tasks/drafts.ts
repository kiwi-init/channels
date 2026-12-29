import { useCallback, useSyncExternalStore } from "react"

const texts = new Map<string, string>()
const listeners = new Set<() => void>()

export const reasonKey = (code: string, task: number, what: "send-back" | "cancel"): string => `${code}/${task}/${what}`

export function setReason(key: string, text: string): void {
  if (text) texts.set(key, text)
  else texts.delete(key)
  for (const l of listeners) l()
}

export const reasonNow = (key: string): string => texts.get(key) ?? ""

export function reasonTaken(key: string, sent: string): void {
  if (texts.get(key)?.trim() === sent.trim()) setReason(key, "")
}

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function useReason(key: string): [string, (text: string) => void] {
  const read = () => reasonNow(key)
  return [useSyncExternalStore(subscribe, read, read), useCallback((text: string) => setReason(key, text), [key])]
}
