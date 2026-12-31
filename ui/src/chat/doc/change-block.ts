import { blocksOf, removeBlock, rewriteBlock } from "@kiwi/core/doc/blocks.ts"
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts"
import type { DocBlockRef } from "@kiwi/core/protocol.ts"
import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { NOT_YET, withLiveDoc, type LiveDocTimes } from "~/chat/doc/live"

type OpenThreadDoc = (thread: string, th: string, on: (e: DocEvent) => void) => PipeIn

const TIMES: LiveDocTimes = { wait: 15_000, linger: 5_000 }

function threadOfBlock(docs: ReadonlyMap<string, string>, th: string): string | null {
  for (const [thread, id] of docs) if (id === th) return thread
  return null
}

export type BlockChange = "done" | "no-doc" | "late" | "stuck"

export async function changeBlock(open: OpenThreadDoc, docs: ReadonlyMap<string, string>, block: DocBlockRef, wordsNow: () => string | null, times: LiveDocTimes = TIMES): Promise<BlockChange> {
  const thread = threadOfBlock(docs, block.th)
  if (!thread) return "no-doc"
  try {
    const end = await withLiveDoc(
      (th, on) => open(thread, th ?? block.th, on),
      block.th,
      times,
      (doc, arrival) => {
        const words = wordsNow()
        if (words === null) return removeBlock(doc, block.id) || NOT_YET
        return (arrival !== "coming" && rewriteBlock(doc, block.id, words)) || NOT_YET
      }
    )
    if (end.kind === "ran") return "done"
    if (end.kind === "refused") return end.isFinal ? "stuck" : "late"
    if (end.isFinal || end.arrival === "unreadable") return "stuck"
    return end.arrival === "whole" && !blocksOf(end.doc).some((b) => b.id === block.id) ? "done" : "late"
  } catch {
    // The channel already has the edit or deletion, so a document that can't be opened is one to try again, not a change that failed.
    return "late"
  }
}
