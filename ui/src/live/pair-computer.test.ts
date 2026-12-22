import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import { t } from "~/i18n/i18n"
import { onAnnounce } from "~/kit/toasts"
import { pairThisComputer } from "~/live/pair-computer"

let logged: ReturnType<typeof spyOn<Console, "error">>
let said: { text: string; tone: string }[] = []
let stop = () => {}

beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {})
  said = []
  stop = onAnnounce((text, tone) => void said.push({ text, tone }))
})

afterEach(() => {
  stop()
  logged.mockRestore()
})

describe("pairing this computer when the app starts (#3326)", () => {
  test("a refused pairing says so, and that it is tried again, without the raw error", async () => {
    const refused = new Error('unknown verb "adopt"')
    await pairThisComputer(() => Promise.reject(refused))
    expect(said).toEqual([{ text: "Couldn't add this computer to your devices. Channels tries again the next time it opens.", tone: "error" }])
    expect(logged).toHaveBeenCalledWith(t("live.computer.pair.failed"), refused)
  })

  test("a computer that pairs, or already is, says nothing", async () => {
    await pairThisComputer(() => Promise.resolve(null))
    expect(said).toEqual([])
  })
})
