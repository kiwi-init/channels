import { describe, expect, test } from "bun:test"
import { splitTail } from "~/kit/title"

describe("a long name keeps its end in sight", () => {
  test("short names stay whole; long ones split off their last characters", () => {
    expect(splitTail("design")).toBeNull()
    expect(splitTail("add-done-command-to-the-todo-cli-fork-2")).toEqual(["add-done-command-to-the-todo-cli", "-fork-2"])
  })
})
