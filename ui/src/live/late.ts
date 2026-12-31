import { useMemo, useSyncExternalStore } from "react"

import { READ_FLOOR, seenIn } from "@kiwi/app/threads.ts"
import type { Reader } from "@kiwi/channel/reader.ts"
import { holds, lateIn, notePassed, watchPassed, type ShownIn, type Stretch } from "@kiwi/channel/unopened.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"

type Seen = Readonly<Record<string, number>>

export type IsNew = (seq: number, readTo: number) => boolean

export const byMark: IsNew = (seq, readTo) => seq > readTo

export function useIsNew(reader: Reader, where: ShownIn, seen: Seen, deleted: { has(seq: number): boolean }): IsNew {
  const late = useSyncExternalStore(watchPassed, () => lateIn(reader, where))
  const floor = seen[READ_FLOOR] ?? 0
  return useMemo(() => (seq, readTo) => (seq > readTo || (seq > floor && holds(late, seq))) && !deleted.has(seq), [late, floor, deleted])
}

function firstFrom(messages: readonly Wire[], seq: number): number {
  let low = 0
  let high = messages.length
  while (low < high) {
    const mid = (low + high) >> 1
    if ((messages[mid]?.seq ?? 0) < seq) low = mid + 1
    else high = mid
  }
  return low
}

function openIn(messages: readonly Wire[], late: readonly Stretch[], isShown: (m: Wire) => boolean): number[] {
  const out: number[] = []
  for (const [from, upTo] of late)
    for (let i = firstFrom(messages, from); i < messages.length; i++) {
      const m = messages[i]
      if (!m || m.seq > upTo) break
      if (isShown(m)) out.push(m.seq)
    }
  return out
}

export function passed(reader: Reader, messages: readonly Wire[], upTo: number, shownIn: ShownIn, isShown: (m: Wire) => boolean): void {
  notePassed(reader, upTo, seenIn(reader)[READ_FLOOR] ?? 0, shownIn, (late) => openIn(messages, late, isShown))
}
