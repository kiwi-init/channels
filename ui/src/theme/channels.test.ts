import { expect, test } from "bun:test"

import { CHANNELS_OLED } from "~/theme/channels"

test("OLED Black, which the iPhone app offers, stays pure black", () => {
  expect(CHANNELS_OLED.colors.bg).toBe("#000000")
  expect(CHANNELS_OLED.colors["on-ink"]).toBe("#000000")
})
