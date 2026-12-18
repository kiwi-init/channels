import { expect, test } from "bun:test"

import { cleanExcerpt, MAX_EXCERPT } from "~/chat/quote"
import { cutText } from "~/kit/cut-text"

const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

test("a cut never splits an emoji into half a character", () => {
  expect(cutText("ab😀cd", 3)).toBe("ab")
  expect(cutText("ab😀cd", 4)).toBe("ab😀")
  expect(cutText("abc", 2)).toBe("ab")
  expect(cutText("abc", 5)).toBe("abc")
  expect(cutText("abc", 0)).toBe("")
})

test("a long quote that ends on an emoji at the cut keeps whole characters", () => {
  const out = cleanExcerpt(`${"a".repeat(MAX_EXCERPT - 2)}😀😀😀`)
  expect(lone.test(out)).toBe(false)
  expect(out.endsWith("…")).toBe(true)
})
