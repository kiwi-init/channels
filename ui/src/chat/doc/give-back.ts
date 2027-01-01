type Take = (block: string) => void

const GLOBAL = ""
const removers = new Map<string, Set<Take>>()
const forgetters = new Set<(channel: string) => void>()

export function onTakeOut(take: Take, channel?: string): () => void {
  const scope = channel ?? GLOBAL
  let set = removers.get(scope)
  if (!set) {
    set = new Set<Take>()
    removers.set(scope, set)
  }
  set.add(take)
  return () => {
    set.delete(take)
    if (set.size === 0) removers.delete(scope)
  }
}

export function takeOutBlock(block: string, channel?: string): void {
  if (channel) {
    for (const take of removers.get(channel) ?? []) take(block)
    for (const take of removers.get(GLOBAL) ?? []) take(block)
    return
  }
  for (const set of removers.values()) for (const take of set) take(block)
}

export function onForgetChannelDocs(fn: (channel: string) => void): () => void {
  forgetters.add(fn)
  return () => void forgetters.delete(fn)
}

export function forgetChannelGiveBack(channel: string): void {
  removers.delete(channel)
}

export function notifyForgetChannelDocs(channel: string): void {
  forgetChannelGiveBack(channel)
  for (const fn of forgetters) fn(channel)
}
