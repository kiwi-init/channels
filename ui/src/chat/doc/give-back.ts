type Take = (block: string) => void

const GLOBAL = ""
const takers = new Map<string, Set<Take>>()
const removers = new Map<string, Set<Take>>()
const forgetters = new Set<(channel: string) => void>()

function add(bus: Map<string, Set<Take>>, scope: string, take: Take): () => void {
  let set = bus.get(scope)
  if (!set) {
    set = new Set<Take>()
    bus.set(scope, set)
  }
  set.add(take)
  return () => {
    set.delete(take)
    if (set.size === 0) bus.delete(scope)
  }
}

function emit(bus: Map<string, Set<Take>>, block: string, scope?: string): void {
  if (scope) {
    for (const take of bus.get(scope) ?? []) take(block)
    for (const take of bus.get(GLOBAL) ?? []) take(block)
    return
  }
  for (const set of bus.values()) for (const take of set) take(block)
}

export function onGiveBack(take: Take, channel?: string): () => void {
  return add(takers, channel ?? GLOBAL, take)
}

export function giveBackBlock(block: string, channel?: string): void {
  emit(takers, block, channel)
}

export function onTakeOut(take: Take, channel?: string): () => void {
  return add(removers, channel ?? GLOBAL, take)
}

export function takeOutBlock(block: string, channel?: string): void {
  emit(removers, block, channel)
}

export function onForgetChannelDocs(fn: (channel: string) => void): () => void {
  forgetters.add(fn)
  return () => void forgetters.delete(fn)
}

export function forgetChannelGiveBack(channel: string): void {
  takers.delete(channel)
  removers.delete(channel)
}

export function notifyForgetChannelDocs(channel: string): void {
  forgetChannelGiveBack(channel)
  for (const fn of forgetters) fn(channel)
}
