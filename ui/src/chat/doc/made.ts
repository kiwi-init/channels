import { newBlockId } from "~/chat/doc/schema"

export interface MadeLines {
  has: (block: string) => boolean
  add: (block: string) => unknown
}

const byChannel = new Map<string, Set<string>>()

export const madeHere: MadeLines = new Set<string>()

export function madeFor(channel: string): MadeLines {
  let set = byChannel.get(channel)
  if (!set) {
    set = new Set<string>()
    byChannel.set(channel, set)
  }
  return {
    has: (block) => set.has(block) || madeHere.has(block),
    add: (block) => set.add(block),
  }
}

export function forgetChannelMade(channel: string): void {
  byChannel.delete(channel)
}

export const thisWindow = newBlockId()
