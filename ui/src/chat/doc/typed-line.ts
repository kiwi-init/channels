import type { Node } from "prosemirror-model"
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state"

import { isEmpty } from "~/chat/doc/blocks"
import { thisWindow } from "~/chat/doc/made"
import { attrsOf, newBlockId, schema, type BlockAttrs, type BlockKind } from "~/chat/doc/schema"

export function makeBlock(kind: BlockKind, author: string, at: number, text = ""): Node {
  const attrs: BlockAttrs = { id: newBlockId(), kind, author, at, by: thisWindow, re: null, quote: null }
  return schema.nodes.block.create(attrs, schema.nodes.paragraph.create(null, text ? schema.text(text) : null))
}

export function typedLine(state: EditorState, author: string, at: number): Transaction {
  const { doc, selection, tr } = state
  const line = makeBlock("text", author, at)
  const first = doc.child(0)
  const isFresh = doc.childCount === 1 && attrsOf(first).author === "" && isEmpty(first)
  const isOwn = attrsOf(doc.child(selection.$from.index(0))).author === author
  const from = isFresh ? 0 : isOwn ? selection.$from.after(1) : doc.content.size
  tr.replaceWith(from, isFresh ? doc.content.size : from, line)
  return tr.setSelection(TextSelection.create(tr.doc, from + 2))
}
