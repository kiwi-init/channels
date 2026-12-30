import { afterAll, expect, test } from "bun:test"

import { BASE_TITLE, titleCount, titleName } from "~/kit/window-title"

const before = globalThis.document
const page = { title: "" }
Object.assign(globalThis, { document: page })
afterAll(() => Object.assign(globalThis, { document: before }))

test("the window's title keeps both where you are and how much is unread, whichever changes last", () => {
  titleName("releases · kiwi · Channels")
  titleCount(3)
  expect(page.title).toBe("(3) releases · kiwi · Channels")
  titleName("kiwi · Channels")
  expect(page.title).toBe("(3) kiwi · Channels")
  titleCount(0)
  expect(page.title).toBe("kiwi · Channels")
  titleName(BASE_TITLE)
  expect(page.title).toBe("Channels")
})
