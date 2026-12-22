import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import { onAnnounce } from "~/kit/toasts"
import { pairThisComputer } from "~/live/pair-computer"

const LEVELS = ["error", "warn", "info", "log", "debug"] as const
let logged: ReturnType<typeof spyOn>[] = []
let said: { text: string; tone: string }[] = []
let stop = () => {}

beforeEach(() => {
  logged = LEVELS.map((level) => spyOn(console, level).mockImplementation(() => {}))
  said = []
  stop = onAnnounce((text, tone) => void said.push({ text, tone }))
})

afterEach(() => {
  stop()
  for (const spy of logged) spy.mockRestore()
})

describe("pairing this computer when the app starts (#3326)", () => {
  test("a refused pairing says so, and that it is tried again, and the raw error reaches neither the person nor the console", async () => {
    await pairThisComputer(() => Promise.reject(new Error("refused SECRET-MARKER")))
    expect(said).toEqual([{ text: "Couldn't add this computer to your devices. Channels tries again the next time it opens.", tone: "error" }])
    for (const spy of logged) expect(spy).not.toHaveBeenCalled()
  })

  test("a computer that pairs, or already is, says nothing", async () => {
    await pairThisComputer(() => Promise.resolve(null))
    expect(said).toEqual([])
  })
})
