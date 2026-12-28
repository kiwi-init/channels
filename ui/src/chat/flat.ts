import { createContext } from "react"

import type { Message } from "~/model"

export const FlatFeed = createContext(false)

export interface RowPlace {
  flat: boolean
  inThread: boolean
  older: boolean
  spec: boolean
}

export const opensThread = (m: Pick<Message, "onSpec" | "where">, here: RowPlace): boolean =>
  !here.flat && !here.inThread && !here.older && !here.spec && m.onSpec === undefined && (m.where.kind === "room" || m.where.kind === "dm")

export function replyNextAt(list: readonly Message[], i: number): boolean {
  const m = list[i]
  const next = list[i + 1]
  return !!m && !!next && m.thread?.replies === 1 && (next.replyTo === m.seq || next.inThread === m.seq)
}
