import type { Node } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"

import { attrsOf } from "~/chat/doc/schema"

const RUN_MS = 5 * 60_000

export interface Placed {
  node: Node
  pos: number
  index: number
}

export function blocks(doc: Node): Placed[] {
  const out: Placed[] = []
  doc.forEach((node, pos, index) => out.push({ node, pos, index }))
  return out
}

export function isEmpty(block: Node): boolean {
  if (block.childCount > 1) return false
  const only = block.firstChild
  return !only || (only.isTextblock && only.content.size === 0)
}

export function blockAt(state: EditorState): Placed | null {
  const $from = state.selection.$from
  if ($from.depth < 1) return null
  const index = $from.index(0)
  const node = state.doc.child(index)
  return { node, pos: $from.before(1), index }
}

export function continues(prev: Node | undefined, next: Node): boolean {
  if (!prev) return false
  const a = attrsOf(prev)
  const b = attrsOf(next)
  return a.author !== "" && a.author === b.author && a.kind === b.kind && b.at - a.at < RUN_MS
}

export type Made = (block: string) => boolean

export function emptyHidden(block: Node, me: string, here: string | null, made: Made): boolean {
  if (!isEmpty(block)) return false
  const { author, id } = attrsOf(block)
  return author !== me || (id !== here && !made(id))
}

export function unreply(state: EditorState, id: string): Transaction | null {
  const b = blocks(state.doc).find((x) => attrsOf(x.node).id === id)
  if (!b) return null
  return state.tr.setMeta("addToHistory", false).setNodeMarkup(b.pos, undefined, { ...b.node.attrs, re: null, quote: null })
}
