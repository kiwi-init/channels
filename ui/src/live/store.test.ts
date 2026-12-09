import { describe, expect, test } from "bun:test"
import { publish, publishHome, runWhenOpened, type Run } from "~/live/store"

const run = (code: string) => ({ code }) as Run
const channel = (code: string) => ({ code }) as never

describe("a new project's run is waited for, not missed", () => {
  test("a run already open comes back at once", async () => {
    publish({ code: "a", channel: channel("a"), run: run("a") })
    expect((await runWhenOpened("a", 1_000))?.code).toBe("a")
    publish(null)
  })

  test("a run that opens after the ask comes back when it opens", async () => {
    const waiting = runWhenOpened("b", 1_000)
    publish({ code: "b", channel: channel("b"), run: null })
    publish({ code: "b", channel: channel("b"), run: run("b") })
    expect((await waiting)?.code).toBe("b")
    publish(null)
  })

  test("a run kept for Home counts too", async () => {
    const waiting = runWhenOpened("c", 1_000)
    publishHome("c", { channel: channel("c"), run: run("c") })
    expect((await waiting)?.code).toBe("c")
    publishHome("c", null)
  })

  test("a run that never opens gives up after the wait", async () => {
    const began = Date.now()
    expect(await runWhenOpened("d", 50)).toBeNull()
    expect(Date.now() - began).toBeGreaterThanOrEqual(45)
  })
})
