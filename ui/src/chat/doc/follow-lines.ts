import type * as Y from "yjs"
import { blocksOf, type Block } from "@kiwi/core/doc/blocks.ts"

import { isCorrected, isPostedHere, lineCorrected, lineRefused, numberedLines } from "~/chat/doc/own-lines"
import type { BlockChange, Message } from "~/model"
import { wordsRaw } from "~/words"

export const OTHERS_FIRST_MS = 25_000
const TIMER_SLACK_MS = 20

export type CorrectLine = (seq: number, edited: string | null, block: string, refusedAfter: () => void) => Promise<BlockChange>

type Behind = { kind: "deleted"; seq: number } | { kind: "edited"; seq: number; at: number; text: string; from: number }

export interface LineFollower {
  take: (messages: readonly Message[], isDeleted?: (seq: number) => boolean) => void
  stop: () => void
}

const isPosted = (b: Block, me: string): boolean => b.author === me && b.kind === "text" && (!!b.posted || !!b.sent)

export function followLines(doc: Y.Doc, me: string, correct: CorrectLine, waitMs = OTHERS_FIRST_MS): LineFollower {
  let behind = new Map<string, Behind>()
  const settled = new Map<string, Behind>()
  const busy = new Set<string>()
  const resting = new Map<string, Behind>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let queued = false
  let stopped = false

  const isSame = (a: Behind | undefined, b: Behind): boolean => a?.kind === b.kind && (a.kind !== "edited" || b.kind !== "edited" || (a.at === b.at && a.text === b.text))

  const later = (ms: number, then: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      then()
      look()
    }, ms)
    timers.add(timer)
  }

  const settle = (id: string, change: Behind, isRefused = false): void => {
    settled.set(id, change)
    if (change.kind === "edited" && !isRefused) lineCorrected(id, change)
  }

  const start = async (id: string, change: Behind): Promise<void> => {
    busy.add(id)
    let end: BlockChange
    let isRefused = false
    const refusedAfter = (): void => {
      isRefused = true
      if (change.kind === "edited") lineRefused(id, change)
    }
    try {
      end = await correct(change.seq, change.kind === "edited" ? change.text : null, id, refusedAfter)
    } catch {
      // The channel can't be read just now: the line stays as it is, and the next look tries again.
      end = "late"
    }
    if (stopped) return
    busy.delete(id)
    if (end === "late") {
      resting.set(id, change)
      later(waitMs, () => void (resting.get(id) === change && resting.delete(id)))
    } else settle(id, change, isRefused || end === "stuck")
    look()
  }

  function look(): void {
    if (stopped || !behind.size) return
    for (const b of blocksOf(doc)) {
      const change = behind.get(b.id)
      if (!change || busy.has(b.id) || !isPosted(b, me) || isSame(settled.get(b.id), change) || isSame(resting.get(b.id), change)) continue
      if (change.kind === "edited") {
        if (Date.now() < change.from) continue
        if (b.text === change.text) {
          settle(b.id, change)
          continue
        }
      }
      void start(b.id, change)
    }
  }

  const lookSoon = (): void => {
    if (queued || !behind.size) return
    queued = true
    queueMicrotask(() => {
      queued = false
      look()
    })
  }
  doc.on("update", lookSoon)

  return {
    take: (messages, isDeleted = () => false) => {
      const next = new Map<string, Behind>()
      for (const m of messages) {
        if (m.from !== me || m.block === undefined || m.pending) continue
        if (m.deleted) next.set(m.block, { kind: "deleted", seq: m.seq })
        else if (m.edited !== undefined) {
          const change: Behind = { kind: "edited", seq: m.seq, at: m.edited, text: wordsRaw(m.text), from: Date.now() + waitMs }
          if (!isPostedHere(m.block) || isCorrected(m.block, change)) continue
          const had = behind.get(m.block)
          next.set(m.block, had && isSame(had, change) ? had : change)
          if (!isSame(had, change)) later(waitMs + TIMER_SLACK_MS, () => {})
        }
      }
      for (const { block, seq } of numberedLines()) if (isDeleted(seq)) next.set(block, { kind: "deleted", seq })
      behind = next
      lookSoon()
    },
    stop: () => {
      stopped = true
      doc.off("update", lookSoon)
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}
