import type { OnScreen } from "@kiwi/channel/task-actions.ts"
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { SETTLE_MS, useSettled } from "~/tasks/settled"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const ONE: OnScreen = { seen: 5, round: 1, at: "a" }
const TWO: OnScreen = { seen: 5, round: 2, at: "b" }

async function mounted(first: Record<string, OnScreen>) {
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { now: Record<string, OnScreen> }) => {
    live = useSettled(new Map(Object.entries(p.now)))
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const render = (now: Record<string, OnScreen>) => act(async () => root.render(<Probe now={now} />))
  await render(first)
  const press = async (key: string, now: OnScreen) => {
    let went: boolean | undefined
    await act(async () => {
      went = live?.press(key, (on) => JSON.stringify(on) === JSON.stringify(now))
    })
    return went
  }
  const passes = (ms: number) => act(async () => void jest.advanceTimersByTime(ms))
  const early = () => live?.press
  return { render, press, early, passes, on: (key: string) => live?.on(key), close: () => act(async () => root.unmount()) }
}

test("a change right before a press is refused, and the next press counts", async () => {
  const view = await mounted({ t: ONE })
  expect(await view.press("t", ONE)).toBe(true)
  await view.render({ t: TWO })
  await view.passes(SETTLE_MS - 1)
  expect(await view.press("t", TWO)).toBe(false)
  expect(await view.press("t", TWO)).toBe(true)
  await view.close()
})

test("a refusal that arrives late never brings back an older state", async () => {
  const view = await mounted({ t: ONE })
  const early = view.early()
  await view.render({ t: TWO })
  await view.passes(SETTLE_MS)
  await act(async () => void early?.("t", (on) => JSON.stringify(on) !== JSON.stringify(ONE)))
  expect(await view.press("t", TWO)).toBe(true)
  await view.close()
})

test("a change that has been on screen for a moment needs no extra press", async () => {
  const view = await mounted({ t: ONE })
  await view.render({ t: TWO })
  await view.passes(SETTLE_MS)
  expect(await view.press("t", TWO)).toBe(true)
  await view.close()
})

test("redrawing the same state doesn't start the moment again", async () => {
  const view = await mounted({ t: ONE })
  await view.render({ t: TWO })
  await view.passes(SETTLE_MS - 1)
  await view.render({ t: { ...TWO } })
  await view.passes(1)
  expect(view.on("t")).toEqual(TWO)
  await view.close()
})

test("another task on the same screen is taken as it is, and one task's change leaves the others alone", async () => {
  const view = await mounted({ t: ONE })
  await view.render({ t: ONE, u: TWO })
  expect(view.on("u")).toEqual(TWO)
  await view.render({ t: TWO, u: TWO })
  expect(view.on("t")).toEqual(ONE)
  expect(await view.press("u", TWO)).toBe(true)
  expect(view.on("t")).toEqual(ONE)
  await view.render({ t: TWO, u: TWO, w: ONE })
  expect(view.on("t")).toEqual(ONE)
  await view.render({ v: ONE })
  expect(await view.press("v", ONE)).toBe(true)
  await view.close()
})
