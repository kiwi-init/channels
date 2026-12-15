import { describe, expect, test } from "bun:test"

import { caretAwareness, caretShown, tinted, toneOf } from "~/chat/doc/carets"

describe("whose carets the doc draws (T2106)", () => {
  test("another person's caret shows; your own other windows' carets and this window's don't", () => {
    const shown = caretShown("jow")
    expect(shown(1, 2, { user: { name: "atlas" }, kiwi: { author: "atlas", selection: null } })).toBe(true)
    expect(shown(1, 2, { user: { name: "jow" }, kiwi: { author: "jow", selection: { block: "b1", text: "" } } })).toBe(false)
    expect(shown(1, 1, { kiwi: { author: "atlas" } })).toBe(false)
    expect(shown(1, 3, { user: { name: "maya" } })).toBe(true)
    expect(shown(1, 4, null)).toBe(true)
  })
})

describe("member colors reach the carets without y-prosemirror warning on every redraw", () => {
  test("a palette name rides as the tone, under a hex the cursor plugin accepts; other fields and hex colors pass through", () => {
    const states = new Map<number, Record<string, unknown>>([
      [1, { user: { name: "atlas", color: "orange" }, kiwi: { author: "atlas" } }],
      [2, { user: { name: "maya", color: "#c2386f" } }],
      [3, { cursor: null }],
    ])
    const out = tinted(states)
    expect(out.get(1)).toEqual({ user: { name: "atlas", color: "#000000", tone: "orange" }, kiwi: { author: "atlas" } })
    expect(out.get(2)).toBe(states.get(2)!)
    expect(out.get(3)).toBe(states.get(3)!)
    expect((states.get(1)!["user"] as { color: string }).color).toBe("orange")
    expect(toneOf({ color: "#000000", tone: "orange" })).toBe("orange")
    expect(toneOf({ color: "blue" })).toBe("blue")
  })

  test("with nothing to tint the same map comes back, and the wrapped awareness keeps everything else", () => {
    const states = new Map([[2, { user: { color: "#c2386f" } }]])
    expect(tinted(states)).toBe(states)
    const awareness = {
      clientID: 7,
      getStates: () => new Map([[1, { user: { color: "pink" } }]]),
      on(this: { clientID: number }) {
        return this.clientID
      },
    }
    const wrapped = caretAwareness(awareness)
    expect(wrapped.clientID).toBe(7)
    expect(wrapped.on()).toBe(7)
    expect(wrapped.getStates().get(1)).toEqual({ user: { color: "#000000", tone: "pink" } })
  })
})
