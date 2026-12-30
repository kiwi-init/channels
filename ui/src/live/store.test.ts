import { describe, expect, test } from "bun:test"
import { makeActions } from "~/live/actions"
import { cameBack, goneNow, leavingOnPurpose, markGone, publish, publishHome, runWhenOpened, whenLandedOrClosed, type Run } from "~/live/store"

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

describe("an answer isn't waited for without an end", () => {
  const at = (...seqs: number[]) => ({ code: "w", messages: seqs.map((seq) => ({ seq })) }) as unknown as Run

  test("a message that never comes back frees the question after the wait", async () => {
    publish({ code: "w", channel: channel("w"), run: at(1) })
    const began = Date.now()
    await whenLandedOrClosed("w", 2, 50)
    expect(Date.now() - began).toBeGreaterThanOrEqual(45)
    publish(null)
  })

  test("one that comes back ends the wait at once", async () => {
    publish({ code: "w", channel: channel("w"), run: at(1) })
    const began = Date.now()
    const waiting = whenLandedOrClosed("w", 2, 5_000)
    publish({ code: "w", channel: channel("w"), run: at(1, 2) })
    await waiting
    expect(Date.now() - began).toBeLessThan(1_000)
    publish(null)
  })
})

describe("being removed from a channel is said", () => {
  test("not when you left it yourself, but again after you came back", () => {
    leavingOnPurpose("g")
    markGone({ code: "g", title: "Garden", why: "removed" })
    expect(goneNow()).toBeNull()
    cameBack("g")
    markGone({ code: "g", title: "Garden", why: "removed" })
    expect(goneNow()?.why).toBe("removed")
    markGone({ code: "g", title: "Garden", why: "closed" })
    expect(goneNow()?.why).toBe("closed")
  })
})

test("marking as read after the channel closed does nothing instead of breaking the page", () => {
  expect(() => makeActions().markRead("not-open", { kind: "room", room: "general" })).not.toThrow()
})
