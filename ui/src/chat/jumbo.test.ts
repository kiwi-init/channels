import { expect, test } from "bun:test"

import { jumbo } from "~/chat/jumbo"

test("one to three emoji on their own are shown big", () => {
  for (const said of ["🎉", " 👍 ", "🔥🔥", "👍🏽", "👩‍💻", "🇧🇷", "❤️", "🎉 🎉 🎉"]) expect(jumbo(said)).toBe(true)
})

test("words, numbers, four emoji or nothing stay text", () => {
  for (const said of ["", "ok 👍", "👍 ok", "1", "#", "🎉🎉🎉🎉", ":)", "**🎉**"]) expect(jumbo(said)).toBe(false)
})
