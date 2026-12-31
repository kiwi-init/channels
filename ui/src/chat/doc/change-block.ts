import type * as Y from "yjs"
import { blocksOf, removeBlock, rewriteBlock } from "@kiwi/core/doc/blocks.ts"
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts"
import type { DocBlockRef } from "@kiwi/core/protocol.ts"
import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { NOT_YET, withLiveDoc, type Arrived, type LiveDocTimes } from "~/chat/doc/live"

type OpenThreadDoc = (thread: string, th: string, on: (e: DocEvent) => void) => PipeIn

const TIMES: LiveDocTimes = { wait: 15_000, linger: 5_000 }

function threadOfBlock(docs: ReadonlyMap<string, string>, th: string): string | null {
  for (const [thread, id] of docs) if (id === th) return thread
  return null
}

export type BlockChange = { kind: "done" } | { kind: "no-doc" } | { kind: "unreadable" } | { kind: "late"; again: () => Promise<BlockChange> }

const newest = new Map<string, symbol>()

function remove(doc: Y.Doc, id: string, arrival: Arrived): boolean | typeof NOT_YET {
  return removeBlock(doc, id) || (arrival === "whole" ? false : NOT_YET)
}

function rewrite(doc: Y.Doc, id: string, text: string, arrival: Arrived): boolean | typeof NOT_YET {
  if (arrival === "coming") return NOT_YET
  if (rewriteBlock(doc, id, text)) return true
  return arrival === "whole" && !blocksOf(doc).some((b) => b.id === id) ? false : NOT_YET
}

export function changeBlock(open: OpenThreadDoc, docs: ReadonlyMap<string, string>, block: DocBlockRef, text: string | null, times: LiveDocTimes = TIMES): Promise<BlockChange> {
  const thread = threadOfBlock(docs, block.th)
  if (!thread) return Promise.resolve({ kind: "no-doc" })
  const turn = Symbol("change")
  const isNewest = (): boolean => newest.get(block.id) === turn
  newest.set(block.id, turn)
  const attempt = async (): Promise<BlockChange> => {
    if (!isNewest()) return { kind: "done" }
    try {
      const end = await withLiveDoc(
        (th, on) => open(thread, th ?? block.th, on),
        block.th,
        times,
        (doc, arrival) => {
          if (!isNewest()) return false
          return text === null ? remove(doc, block.id, arrival) : rewrite(doc, block.id, text, arrival)
        }
      )
      if (end.kind === "never" && isNewest()) return end.arrival === "unreadable" ? { kind: "unreadable" } : { kind: "late", again: attempt }
    } catch {
      // The channel already has the edit or deletion, so a document that can't be opened is one to try again, not a change that failed.
      return { kind: "late", again: attempt }
    }
    if (isNewest()) newest.delete(block.id)
    return { kind: "done" }
  }
  return attempt()
}
