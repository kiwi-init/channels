import { describe, expect, test } from "bun:test"
import { EditorState } from "prosemirror-state"

import { continues, isEmpty, unreply } from "~/chat/doc/blocks"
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

test("a line counts as empty only without words and without a picture", () => {
  const line = makeBlock("text", "jow", T)
  const picture = line.type.create(line.attrs, [schema.nodes.paragraph.create(), schema.nodes.image.create()])
  expect([isEmpty(line), isEmpty(makeBlock("text", "jow", T, "oi")), isEmpty(picture)]).toEqual([true, false, false])
})
