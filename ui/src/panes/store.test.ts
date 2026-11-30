import { describe, expect, test } from "bun:test"

import { leafOf, savedLayouts, type Leaf } from "~/panes/store"

const main = { kind: "leaf", id: "main", nav: null }
const saved = (doc: unknown) =>
  JSON.stringify({
    c1: {
      root: { kind: "split", id: "split-1", dir: "row", ratio: 0.6, a: main, b: { kind: "leaf", id: "pane-2", nav: { where: { kind: "room", room: "general" } }, doc } },
      focus: "pane-2",
      typing: "main",
    },
  })

describe("saved layouts from before Home was removed (#3713)", () => {
  for (const doc of [{ kind: "home" }, { kind: "home", only: "c2" }, { kind: "gone-kind" }])
    test(`a saved ${JSON.stringify(doc)} pane opens blank and the layout keeps its shape`, () => {
      const layout = savedLayouts(saved(doc)).get("c1")
      expect(layout?.focus).toBe("pane-2")
      expect(layout?.typing).toBe("main")
      expect(layout && leafOf(layout.root, "main")).not.toBeNull()
      expect((layout && (leafOf(layout.root, "pane-2") as Leaf | null))?.doc).toEqual({ kind: "blank" })
    })

  test("a saved Now pane keeps its doc", () => {
    const layout = savedLayouts(saved({ kind: "now" })).get("c1")
    expect((layout && leafOf(layout.root, "pane-2"))?.doc).toEqual({ kind: "now" })
  })
})

describe("a saved terminal pane", () => {
  const docOf = (doc: unknown) => {
    const layout = savedLayouts(saved(doc)).get("c1")
    return (layout && leafOf(layout.root, "pane-2"))?.doc
  }

  test("comes back on the same tmux pane, with its agent", () => {
    expect(docOf({ kind: "terminal", pane: "%12", agent: "win" })).toEqual({ kind: "terminal", pane: "%12", agent: "win" })
    expect(docOf({ kind: "terminal", pane: "%3" })).toEqual({ kind: "terminal", pane: "%3" })
  })

  test("a pane id that isn't tmux's opens blank, and anything else it carried is dropped", () => {
    expect(docOf({ kind: "terminal", pane: "rm -rf" })).toEqual({ kind: "blank" })
    expect(docOf({ kind: "terminal" })).toEqual({ kind: "blank" })
    expect(docOf({ kind: "terminal", pane: "%3", agent: 7, extra: true })).toEqual({ kind: "terminal", pane: "%3" })
  })
})
