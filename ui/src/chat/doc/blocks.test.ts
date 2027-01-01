import { describe, expect, test } from "bun:test"
import type { Node } from "prosemirror-model"
import { EditorState } from "prosemirror-state"

import { continues, emptyHidden, unreply } from "~/chat/doc/blocks"
import { attrsOf, schema } from "~/chat/doc/schema"
import { makeBlock } from "~/chat/doc/typed-line"

const T = 1_700_000_000_000

describe("a run of blocks", () => {
  test("continues when the same author writes the same kind within five minutes", () => {
    const a = makeBlock("text", "jow", T, "a")
    expect(continues(a, makeBlock("text", "jow", T + 60_000, "b"))).toBe(true)
    expect(continues(a, makeBlock("agent", "jow", T + 60_000, "b"))).toBe(false)
    expect(continues(a, makeBlock("text", "maya", T + 60_000, "b"))).toBe(false)
    expect(continues(a, makeBlock("text", "jow", T + 6 * 60_000, "b"))).toBe(false)
    expect(continues(undefined, a)).toBe(false)
  })
})

test("cancelling a reply drops it and keeps the words (T1402)", () => {
  const line = makeBlock("text", "jow", T, "agreed")
  const replied = line.type.create({ ...line.attrs, re: 12, quote: "ship it" }, line.content)
  const state = EditorState.create({ schema, doc: schema.nodes.doc.create(null, [replied]) })
  const tr = unreply(state, attrsOf(replied).id)
  if (!tr) throw new Error("no block")
  const after = state.apply(tr).doc.child(0)
  expect(attrsOf(after)).toMatchObject({ re: null, quote: null })
  expect(after.textContent).toBe("agreed")
})

describe("empty lines on screen (T3317)", () => {
  const empties = (mine: Set<string>, here: string | null, list: Node[]): string[] =>
    list.filter((n) => !emptyHidden(n, "jow", here, (id) => mine.has(id))).map((n) => `${attrsOf(n).author}:${n.textContent}`)

  test("empty lines your other windows and earlier sessions left behind show no placeholder: only this window's line does", () => {
    const old = [makeBlock("text", "jow", T), makeBlock("text", "jow", T + 1), makeBlock("text", "jow", T + 2)]
    const mine = makeBlock("text", "jow", T + 3)
    const shown = empties(new Set([attrsOf(mine).id]), attrsOf(mine).id, [...old, mine])
    expect(shown).toEqual(["jow:"])
  })

  test("an empty line of yours stays visible while your caret is in it, even if another window made it", () => {
    const other = makeBlock("text", "jow", T)
    expect(emptyHidden(other, "jow", attrsOf(other).id, () => false)).toBe(false)
    expect(emptyHidden(other, "jow", null, () => false)).toBe(true)
  })

  test("someone else's empty line stays hidden, and a line with words always shows", () => {
    const theirs = makeBlock("text", "harry", T)
    expect(emptyHidden(theirs, "jow", attrsOf(theirs).id, () => true)).toBe(true)
    expect(emptyHidden(makeBlock("text", "jow", T, "oi"), "jow", null, () => false)).toBe(false)
    expect(emptyHidden(makeBlock("text", "harry", T, "oi"), "jow", null, () => false)).toBe(false)
  })
})
