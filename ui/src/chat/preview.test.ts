import { expect, test } from "bun:test"

import { firstLine, preview } from "~/chat/preview"

const report = "## Where the first load stands\n\nT10 is close.\n\n| Chunk | Before | Now |\n| --- | --- | --- |\n| app | 412 KB | 374 KB |"

test("a reply line names the first line it answers, not the whole message flattened", () => {
  expect(firstLine(report)).toBe("Where the first load stands")
  expect(preview(report)).toBe("Where the first load stands T10 is close. Chunk · Before · Now app · 412 KB · 374 KB")
})

test("the first line skips code fences and keeps its words plain", () => {
  expect(firstLine("```\nbun test\n```\nSee **the** [report](https://x.dev) for `ui`")).toBe("See the report for ui")
  expect(firstLine("")).toBe("")
})
