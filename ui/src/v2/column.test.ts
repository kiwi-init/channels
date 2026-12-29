import { afterEach, describe, expect, test } from "bun:test"

import { columnAt, columnKey, dragColumn, fitColumn, keepColumn, storedColumn } from "~/v2/column"

const at = columnAt(16)
const full = (width: number) => ({ icons: false, width })
const icons = (width: number) => ({ icons: true, width })

describe("the right panel's sizes", () => {
  test("dragging narrower than its text needs snaps to icons and remembers the width it had", () => {
    expect(dragColumn(full(300), -60, at)).toEqual(full(240))
    expect(dragColumn(full(300), at.min - 300 - 10, at)).toEqual(full(at.min))
    expect(dragColumn(full(300), at.snap - 300 - 1, at)).toEqual(icons(300))
  })
  test("dragging the icons out brings back the last width, and further widens it", () => {
    expect(dragColumn(icons(300), at.snap - at.icons - 1, at)).toEqual(icons(300))
    expect(dragColumn(icons(300), at.snap - at.icons, at)).toEqual(full(300))
    expect(dragColumn(icons(300), 350 - at.icons, at)).toEqual(full(350))
    expect(dragColumn(icons(300), 900, at)).toEqual(full(at.max))
  })
  test("a press that doesn't move changes nothing", () => {
    expect(dragColumn(icons(300), 0, at)).toEqual(icons(300))
    expect(dragColumn(full(300), 0, at)).toEqual(full(300))
  })
  test("the keys reach every size", () => {
    expect(columnKey("ArrowRight", full(at.min + 4), at)).toEqual(full(at.min))
    expect(columnKey("ArrowRight", full(at.min), at)).toEqual(icons(at.min))
    expect(columnKey("ArrowRight", icons(300), at)).toEqual(icons(300))
    expect(columnKey("ArrowLeft", icons(300), at)).toEqual(full(300))
    expect(columnKey("Home", full(300), at)).toEqual(icons(300))
    expect(columnKey("End", icons(300), at)).toEqual(full(at.max))
    expect(columnKey("Enter", full(300), at)).toEqual(icons(300))
    expect(columnKey("Enter", icons(300), at)).toEqual(full(300))
    expect(columnKey("Tab", full(300), at)).toBeNull()
  })
  test("larger text raises the narrowest width, so a width kept before is lifted to it", () => {
    const large = columnAt(20)
    expect(large.min).toBeGreaterThan(at.min)
    expect(large.start).toBeGreaterThanOrEqual(large.min)
    expect(fitColumn(120, large)).toBe(large.min)
  })
})

describe("the size survives a restart", () => {
  const g = globalThis as { localStorage?: unknown }
  const was = g.localStorage
  afterEach(() => {
    g.localStorage = was
  })
  test("icons and the width behind them are both kept", () => {
    const kept = new Map<string, string>()
    g.localStorage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) }
    expect(storedColumn()).toEqual(full(232))
    keepColumn(icons(300))
    expect(storedColumn()).toEqual(icons(300))
  })
  test("with storage off it starts at its usual size", () => {
    g.localStorage = {
      getItem: () => {
        throw new Error("off")
      },
    }
    expect(storedColumn()).toEqual(full(232))
  })
})
