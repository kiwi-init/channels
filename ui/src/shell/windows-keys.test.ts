import { describe, expect, test } from "bun:test"

import { windowsKey } from "./windows-keys"

const press = (key: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>> = { ctrlKey: true }) =>
  windowsKey({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods })

describe("the keys the menu bar showed on Windows", () => {
  test("run the same commands", () => {
    expect(press("n")).toEqual({ command: "new-channel" })
    expect(press("w")).toEqual({ command: "close-pane" })
    expect(press("3")).toEqual({ command: "channel-3" })
    expect(press("=")).toEqual({ text: "bigger" })
    expect(press("+", { ctrlKey: true, shiftKey: true })).toEqual({ text: "bigger" })
    expect(press("-")).toEqual({ text: "smaller" })
    expect(press("0")).toEqual({ text: "reset" })
    expect(press("m")).toEqual({ window: "minimize" })
  })

  test("full screen and help have Windows' own keys", () => {
    expect(press("F11", {})).toEqual({ window: "fullscreen" })
    expect(press("F1", {})).toEqual({ help: true })
  })

  test("typing, AltGr and other chords stay as they are", () => {
    for (const mods of [{}, { ctrlKey: true, altKey: true }, { ctrlKey: true, shiftKey: true }, { metaKey: true }]) for (const key of ["n", "3", "r"]) expect(press(key, mods)).toBeNull()
    for (const key of ["a", "c", "v", "x", "z", "y", "f", "k", "d", "r"]) expect(press(key)).toBeNull()
  })
})
