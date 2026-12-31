import { describe, expect, test } from "bun:test"

import { applyMarks, boxesIn, carryBoxes, markOf, placeMark } from "~/specs/boxes"

const twins = "## Done when\n- [ ] Tested\n- [ ] Export\n- [ ] Tested"

describe("a box is found by its whole label", () => {
  test("not by a part of another one", () => {
    const text = "- [ ] Export\n- [ ] Do not export"
    expect(applyMarks(text, [markOf(boxesIn(text), 0, true)])).toBe("- [x] Export\n- [ ] Do not export")
    expect(placeMark("- [ ] Do not export", markOf(boxesIn(text), 0, true))).toEqual({ box: "Export", why: "gone" })
  })

  test("two with the same words go by position while the list around them is the same", () => {
    const last = markOf(boxesIn(twins), 2, true)
    expect(placeMark(`# Title\n\n${twins}`, last)).toEqual({ text: "# Title\n\n## Done when\n- [ ] Tested\n- [ ] Export\n- [x] Tested" })
    expect(placeMark(twins.replace("Export", "Import"), last)).toEqual({ box: "Tested", why: "twice" })
    expect(placeMark(twins.replace("\n- [ ] Tested", ""), last)).toEqual({ box: "Tested", why: "twice" })
  })

  test("Windows line ends are kept", () => {
    const text = twins.replaceAll("\n", "\r\n")
    expect(applyMarks(text, [markOf(boxesIn(text), 1, true)])).toBe(text.replace("[ ] Export", "[x] Export"))
  })

  test("only the boxes under Done when are listed, if there are any", () => {
    expect(boxesIn(`- [ ] Aside\n${twins}`).map((b) => b.listed)).toEqual([false, true, true, true])
    expect(boxesIn("- [ ] Aside").map((b) => b.listed)).toEqual([true])
  })
})

describe("the ticks of others go into an edit", () => {
  test("on the box they were made on, also when another says the same", () => {
    const now = twins.replace("- [ ] Tested", "- [x] Tested")
    expect(carryBoxes(twins, now, `# New title\n\n${twins}`)).toBe(`# New title\n\n${now}`)
  })

  test("or the edit isn't joined at all", () => {
    const now = twins.replace("- [ ] Tested", "- [x] Tested")
    expect(carryBoxes(twins, now, twins.replace("Export", "Import"))).toBeNull()
    expect(carryBoxes(twins, twins.replace("[ ] Export", "[x] Export"), twins.replace("Export", "Import"))).toBeNull()
    expect(carryBoxes(twins, twins.replace("Export", "Import"), twins)).toBeNull()
  })
})
