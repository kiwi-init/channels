import type { Node } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"

import { attrsOf } from "~/chat/doc/schema"

const RUN_MS = 5 * 60_000

export function isEmpty(block: Node): boolean {
  if (block.childCount > 1) return false
  const only = block.firstChild
  return !only || (only.isTextblock && only.content.size === 0)
}

export function blockAt(state: EditorState): Node | null {
  const $from = state.selection.$from
  if ($from.depth < 1) return null
  return state.doc.child($from.index(0))
}

export function continues(prev: Node | undefined, next: Node): boolean {
  if (!prev) return false
  const a = attrsOf(prev)
  const b = attrsOf(next)
  return a.author !== "" && a.author === b.author && a.kind === b.kind && b.at - a.at < RUN_MS
}

export function unreply(state: EditorState, id: string): Transaction | null {
  let tr: Transaction | null = null
  state.doc.forEach((node, pos) => {
    if (!tr && attrsOf(node).id === id) tr = state.tr.setMeta("addToHistory", false).setNodeMarkup(pos, undefined, { ...node.attrs, re: null, quote: null })
  })
  return tr
}
