import { describe, expect, test } from "bun:test"

import { findWantedTask, specOfWanted } from "~/live/open-message"

const hasSpec = (seq: number): boolean => seq === 150

describe("where a message opens when its thread has a spec (T501)", () => {
  test("the spec's own number opens the spec, also before its message is loaded", () => {
    expect(specOfWanted({ code: "kiwi", seq: 150 }, "kiwi", hasSpec)).toBe(150)
  })

  test("anything said about it opens where it was said, since a spec has no chat", () => {
    expect(specOfWanted({ code: "kiwi", seq: 151 }, "kiwi", hasSpec)).toBeUndefined()
  })

  test("a number wanted in another channel opens nothing here", () => {
    expect(specOfWanted({ code: "ops", seq: 150 }, "kiwi", hasSpec)).toBeUndefined()
  })
})

describe("a task a link asks for", () => {
  const link = { code: "kiwi", task: 123 }
  const caughtUp = { code: "kiwi", connection: "live" as const, tasks: [{ id: 1 }] }

  test("isn't called missing while the channel shows only what this computer kept", () => {
    expect(findWantedTask(link, { ...caughtUp, loading: true })).toBe("waiting")
    expect(findWantedTask(link, { ...caughtUp, behind: true })).toBe("waiting")
    expect(findWantedTask(link, { ...caughtUp, connection: "connecting" })).toBe("waiting")
    expect(findWantedTask(link, caughtUp)).toBe("missing")
  })

  test("opens as soon as it's there, and only in its own channel", () => {
    expect(findWantedTask(link, { ...caughtUp, behind: true, tasks: [{ id: 123 }] })).toBe("found")
    expect(findWantedTask(link, { ...caughtUp, code: "ops" })).toBe("none")
    expect(findWantedTask(null, caughtUp)).toBe("none")
  })
})
