import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import "~/i18n/en/v2"
import { sayHeld, sayLost, settleUnsaid } from "~/kit/held"
import { onAnnounce, type ToastAction } from "~/kit/toasts"
import { awayFrom, isChannelHold, quietHold, repoHold } from "~/v2/channel-holds"
import { heldNow, holdInPalette, holdValue, settleHeld, undoable, undoHeld } from "~/v2/held"

const id = repoHold("c")
let said: { text: string; action: ToastAction | undefined }[] = []
let removed: string[] = []
let stop = () => {}
const remove = (repo: string) => holdValue(id, `Removed ${repo}`, repo, () => removed.push(repo))

beforeEach(() => {
  said = []
  removed = []
  stop = onAnnounce((text, _tone, action) => said.push({ text, action }))
})

afterEach(() => {
  stop()
  for (const h of heldNow()) undoHeld(h.id)
})

describe("a sheet that closes says what it still holds", () => {
  test("one message with Undo for each of its own changes, none for another channel's", () => {
    remove("a/one")
    holdValue(repoHold("d"), "Removed b/two", "b/two", () => removed.push("b/two"))
    sayHeld((held) => isChannelHold("c", held))
    expect(said.map((s) => s.text)).toEqual(["Removed a/one"])
    said[0]?.action?.run()
    expect(heldNow().map((h) => h.value)).toEqual(["b/two"])
    expect(removed).toEqual([])
  })

  test("two changes held at once each get a message, and each Undo works", () => {
    remove("a/one")
    holdValue(quietHold("c"), "Quiet for 30 min", "30", () => removed.push("quiet"))
    sayHeld((held) => isChannelHold("c", held))
    expect(said.map((s) => s.text)).toEqual(["Removed a/one", "Quiet for 30 min"])
    said[0]?.action?.run()
    expect(heldNow().map((h) => h.id)).toEqual([quietHold("c")])
    said[1]?.action?.run()
    expect(heldNow()).toEqual([])
    expect(removed).toEqual([])
  })

  test("the message is over exactly when the change is: sent or taken back", () => {
    const over: string[] = []
    const listen = (at: number, name: string) => said[at]?.action?.lasts?.until(() => over.push(name))
    remove("a/one")
    holdValue(quietHold("c"), "Quiet for 30 min", "30", () => {})
    sayHeld((held) => isChannelHold("c", held), "kiwi")
    expect(said.map((s) => s.text)).toEqual(["kiwi · Removed a/one", "kiwi · Quiet for 30 min"])
    const stops = [listen(0, "repo"), listen(1, "quiet")]
    settleHeld(quietHold("c"))
    expect(over).toEqual(["quiet"])
    stops[1]?.()
    undoHeld(id)
    expect(over).toEqual(["quiet", "repo"])
    stops[0]?.()
  })

  test("its Undo never takes back a later change of the same kind", () => {
    remove("a/one")
    sayHeld((held) => isChannelHold("c", held))
    settleHeld(id)
    remove("a/two")
    said[0]?.action?.run()
    expect(said.at(-1)?.text).toBe("Too late to undo: Removed a/one")
    expect(removed).toEqual(["a/one"])
    expect(heldNow().map((h) => h.value)).toEqual(["a/two"])
  })
})

describe("a part that breaks hands over what is held", () => {
  test("an answer picked in the palette gets a message with Undo", () => {
    let sent = 0
    holdInPalette("c:ask", "Yes", () => sent++)
    sayLost()
    expect(said.map((s) => s.text)).toEqual(["Answered “Yes”"])
    said[0]?.action?.run()
    expect(heldNow()).toEqual([])
    expect(sent).toBe(0)
  })

  test("the clean-up of the broken part leaves the handed-over Undo and its time alone", () => {
    let size = "large"
    undoable("size", "Text size · Large", () => (size = "normal"))
    remove("a/one")
    sayLost()
    const before = heldNow()
    settleUnsaid("size")
    sayHeld((held) => isChannelHold("c", held), "kiwi")
    expect(heldNow()).toBe(before)
    expect(said).toHaveLength(2)
    said[0]?.action?.run()
    expect(size).toBe("normal")
  })

  test("a normal clean-up still settles a change nobody was told about", () => {
    undoable("size", "Text size · Large", () => {})
    settleUnsaid("size")
    expect(heldNow()).toEqual([])
  })

  test("breaking again says nothing twice and doesn't start the time over", () => {
    remove("a/one")
    sayLost()
    const [before] = heldNow()
    sayLost()
    expect(said).toHaveLength(1)
    expect(heldNow()[0]).toBe(before!)
  })
})

test("a held change shows in the bar on every page but its own", () => {
  expect(awayFrom("c", "tasks", repoHold("c"))).toBe(true)
  expect(awayFrom("c", "github", repoHold("c"))).toBe(false)
  expect(awayFrom("c", "tasks", quietHold("c"))).toBe(false)
  expect(awayFrom("c", "tasks", repoHold("d"))).toBe(false)
})
