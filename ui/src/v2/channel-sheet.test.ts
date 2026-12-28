import { describe, expect, test } from "bun:test"
import "~/i18n/en/v2"
import { ladderOf, quietStops, span } from "~/v2/quiet-slider"

describe("quiet time slides over stops", () => {
  test("the stops run 5 min to 4 h, and a time set elsewhere gets a stop of its own", () => {
    expect(quietStops(20)).toEqual([5, 10, 15, 20, 30, 45, 60, 90, 120, 240])
    expect(quietStops(25)).toEqual([5, 10, 15, 20, 25, 30, 45, 60, 90, 120, 240])
  })

  test("the ladder is whoever has the move, then the lead at twice that, then the owner at three times", () => {
    expect(ladderOf(20)).toEqual([20, 40, 60])
  })

  test("past an hour it reads in hours", () => {
    expect([span(45), span(60), span(90), span(240)]).toEqual(["45 min", "1 h", "1.5 h", "4 h"])
  })
})
