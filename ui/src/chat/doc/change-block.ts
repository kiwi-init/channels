import { blocksOf, blockWords, removeBlock, rewriteBlock } from "@kiwi/core/doc/blocks.ts"
import { DOC_LEVEL, writerFloor } from "@kiwi/core/doc/level.ts"
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts"
import type { DocBlockRef } from "@kiwi/core/protocol.ts"
import type { DocEvent } from "../../../../desktop/src/bridge.ts"
import { NOT_NOW, NOT_YET, withLiveDoc, type LiveDocTimes } from "~/chat/doc/live"
import type { BlockChange } from "~/model"

type OpenThreadDoc = (thread: string, th: string, on: (e: DocEvent) => void) => PipeIn

const TIMES: LiveDocTimes = { wait: 15_000, linger: 5_000 }

function threadOfBlock(docs: ReadonlyMap<string, string>, th: string): string | null {
  for (const [thread, id] of docs) if (id === th) return thread
  return null
}

export async function changeBlock(
  open: OpenThreadDoc,
  docs: ReadonlyMap<string, string>,
  block: DocBlockRef,
  wordsNow: (line: string | null) => string | null | undefined | typeof NOT_NOW,
  times: LiveDocTimes = TIMES,
  refusedAfter: () => void = () => {}
): Promise<BlockChange> {
  const thread = threadOfBlock(docs, block.th)
  if (!thread) return "no-doc"
  let isAway = false
  try {
    const end = await withLiveDoc(
      (th, on) => open(thread, th ?? block.th, on),
      block.th,
      times,
      (doc, arrival) => {
        const words = wordsNow(blockWords(doc, block.id))
        isAway = words === NOT_NOW
        if (words === NOT_NOW) return NOT_NOW
        if (words === undefined) return NOT_YET
        if (words === null) return removeBlock(doc, block.id) || NOT_YET
        return (arrival !== "coming" && rewriteBlock(doc, block.id, words)) || NOT_YET
      },
      refusedAfter
    )
    if (isAway) return "late"
    if (end.kind === "ran") return "done"
    if (end.kind === "refused") return end.isFinal ? "stuck" : "late"
    if (end.isFinal || end.arrival === "unreadable") return "stuck"
    if (end.arrival === "whole" && !blocksOf(end.doc).some((b) => b.id === block.id)) return "done"
    return writerFloor(end.doc) > DOC_LEVEL ? "stuck" : "late"
  } catch {
    // The channel already has the edit or deletion, so a document that can't be opened is one to try again, not a change that failed.
    return "late"
  }
}
