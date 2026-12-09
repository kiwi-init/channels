import { describe, expect, test } from "bun:test"

import { opensThread, type RowPlace } from "~/chat/flat"
import type { Where } from "~/model"

const general: Where = { kind: "room", room: "general" }
const main: RowPlace = { flat: false, inThread: false, older: false, spec: false }

describe("a flat main chat opens no side threads", () => {
  test("a row in the general room offers its thread when the feed is not flat", () => {
    expect(opensThread({ where: general }, main)).toBe(true)
  })

  test("no row offers a thread, a reply count or a thread menu item when the feed is flat", () => {
    expect(opensThread({ where: general }, { ...main, flat: true })).toBe(false)
    expect(opensThread({ where: { kind: "dm", with: "atlas" } }, { ...main, flat: true })).toBe(false)
  })

  test("rows already in a thread, older rows and spec rows never open one", () => {
    expect(opensThread({ where: general }, { ...main, inThread: true })).toBe(false)
    expect(opensThread({ where: general }, { ...main, older: true })).toBe(false)
    expect(opensThread({ where: general }, { ...main, spec: true })).toBe(false)
    expect(opensThread({ where: general, onSpec: 3 }, main)).toBe(false)
    expect(opensThread({ where: { kind: "task", task: 1 } }, main)).toBe(false)
  })
})
