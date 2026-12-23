import { expect, test } from "bun:test"

import { linkTaker } from "~/live/link-taker"
import type { Go } from "~/nav"

test("an invite link opened before the relay answered is kept, and opens once it did", () => {
  const gone: Go[] = []
  const go = (g: Go) => void gone.push(g)
  const taker = linkTaker((code) => code === "joined")
  taker.know(go, false)
  taker.take(go, "first")
  taker.take(go, "invited")
  expect(gone).toEqual([])
  taker.know(go, false)
  expect(gone).toEqual([])
  taker.know(go, true)
  expect(gone).toEqual([{ to: "invite", code: "invited" }])
  taker.know(go, false)
  taker.know(go, true)
  expect(gone).toHaveLength(1)
  taker.take(go, "another")
  expect(gone.at(-1)).toEqual({ to: "invite", code: "another" })
})

test("a link to a channel this person is in opens at once, relay or not", () => {
  const gone: Go[] = []
  const go = (g: Go) => void gone.push(g)
  const taker = linkTaker((code) => code === "joined")
  taker.take(go, "joined", true)
  taker.take(go, "joined")
  expect(gone).toEqual([
    { to: "channel", code: "joined", jump: true },
    { to: "channel", code: "joined" },
  ])
})

test("a newer link that opens at once drops the invite kept before it", () => {
  const gone: Go[] = []
  const go = (g: Go) => void gone.push(g)
  const taker = linkTaker((code) => code === "joined")
  taker.know(go, false)
  taker.take(go, "invited")
  taker.take(go, "joined")
  taker.know(go, true)
  taker.know(go, false)
  taker.know(go, true)
  expect(gone).toEqual([{ to: "channel", code: "joined" }])
})
