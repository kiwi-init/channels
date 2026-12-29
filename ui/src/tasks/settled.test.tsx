import type { OnScreen } from "@kiwi/channel/task-actions.ts"
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { SETTLE_MS } from "~/kit/hold"
import type { HomeChannel } from "~/model"
import { useSettled } from "~/tasks/settled"
import { needsItems } from "~/v2/palette"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const page = Object.assign(new EventTarget(), { visibilityState: "visible" })
const show = (visibilityState: "visible" | "hidden") =>
  act(async () => {
    Object.assign(page, { visibilityState })
    page.dispatchEvent(new Event("visibilitychange"))
  })

const saved = { window: Reflect.get(globalThis, "window"), document: Reflect.get(globalThis, "document"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "document", page)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "document", saved.document)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

beforeEach(() => void jest.useFakeTimers())
afterEach(() => void jest.useRealTimers())

const ONE: OnScreen = { seen: 5, round: 1, at: "a" }
const TWO: OnScreen = { seen: 5, round: 2, at: "b" }

async function mounted(first: Record<string, OnScreen>, arriving: "opened" | "unseen" = "opened") {
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { now: Record<string, OnScreen> }) => {
    live = useSettled(new Map(Object.entries(p.now)), arriving)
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

test("a row that is scrolled out keeps what it showed, and a change made meanwhile needs its own moment", async () => {
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { now: OnScreen; displayed: string[] }) => {
    live = useSettled(new Map([["t", p.now]]), "unseen", { displayed: new Set(p.displayed), missed: new Set() })
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const render = (now: OnScreen, ...displayed: string[]) => act(async () => root.render(<Probe now={now} displayed={displayed} />))
  const passes = (ms: number) => act(async () => void jest.advanceTimersByTime(ms))
  await render(ONE, "t")
  await render(ONE)
  await render(ONE, "t")
  expect(live?.on("t")).toEqual(ONE)
  await render(ONE)
  await render(TWO)
  await passes(SETTLE_MS * 5)
  expect(live?.on("t")).toEqual(ONE)
  await render(TWO, "t")
  await passes(SETTLE_MS - 1)
  expect(live?.on("t")).toEqual(ONE)
  await passes(1)
  expect(live?.on("t")).toEqual(TWO)
  await act(async () => root.unmount())
})

test("a row that is out of sight on opening is unseen until it was in view for a moment", async () => {
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { displayed: string[]; missed: string[] }) => {
    live = useSettled(
      new Map([
        ["top", ONE],
        ["below", ONE],
      ]),
      "unseen",
      { displayed: new Set(p.displayed), missed: new Set(p.missed) }
    )
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const render = (displayed: string[], missed: string[]) => act(async () => root.render(<Probe displayed={displayed} missed={missed} />))
  await render([], [])
  await render(["top"], ["below"])
  expect([live?.on("top"), live?.on("below")]).toEqual([ONE, "unseen"])
  await act(async () => void jest.advanceTimersByTime(SETTLE_MS * 5))
  expect(live?.on("below")).toBe("unseen")
  await render(["top", "below"], [])
  await act(async () => void jest.advanceTimersByTime(SETTLE_MS - 1))
  expect(live?.on("below")).toBe("unseen")
  await act(async () => void jest.advanceTimersByTime(1))
  expect(live?.on("below")).toEqual(ONE)
  await act(async () => root.unmount())
})

test("with numbering off nothing is ever unseen", async () => {
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { keys: string[] }) => {
    live = useSettled(new Map(p.keys.map((key) => [key, undefined])), "unseen", { displayed: new Set(), missed: new Set(p.keys) })
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root.render(<Probe keys={["a"]} />))
  await act(async () => root.render(<Probe keys={["a", "b"]} />))
  expect([live?.on("a"), live?.on("b")]).toEqual([undefined, undefined])
  await act(async () => root.unmount())
})

test("numbered or not is decided for each row by its own channel, also after a search brought it back", async () => {
  const channel = (code: string, on: OnScreen | undefined): HomeChannel => ({
    code,
    title: code,
    lead: null,
    leadName: null,
    asks: [{ id: "1", at: 1, what: "Review T4", text: "Icons", act: { kind: "approve-task", task: 4, on } }],
    doneToday: 0,
    red: 0,
    agents: [],
  })
  const answers = { answerQuestion: () => {}, answerPermission: () => {}, approveTask: () => true, approveSpec: () => {} }
  const items = needsItems([channel("numbered", ONE), channel("plain", undefined)], "numbered", answers, () => {})
  const [numbered = "", plain = ""] = items.map((item) => item.key)
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { keys: string[]; missed: string[] }) => {
    const shown = items.filter((item) => p.keys.includes(item.key))
    live = useSettled(new Map(shown.flatMap((item) => (item.decides ? [[item.key, item.decides.on] as const] : []))), "unseen", { displayed: new Set(), missed: new Set(p.missed) })
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const render = (keys: string[], missed: string[] = []) => act(async () => root.render(<Probe keys={keys} missed={missed} />))
  await render([numbered, plain])
  expect([live?.on(numbered), live?.on(plain)]).toEqual([ONE, undefined])
  await render([numbered])
  await render([numbered, plain])
  expect([live?.on(numbered), live?.on(plain)]).toEqual([ONE, undefined])
  await render([plain])
  await render([numbered, plain], [plain])
  expect([live?.on(numbered), live?.on(plain)]).toEqual(["unseen", undefined])
  await act(async () => root.unmount())
})

test("a row whose channel turns numbering on is unseen until it was on screen for a moment, and unnumbered again once it is off", async () => {
  let live: ReturnType<typeof useSettled> | undefined
  const Probe = (p: { now: OnScreen | undefined }) => {
    live = useSettled(new Map([["t", p.now]]), "opened")
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const render = (now: OnScreen | undefined) => act(async () => root.render(<Probe now={now} />))
  await render(undefined)
  expect(live?.on("t")).toBeUndefined()
  await render(ONE)
  expect(live?.on("t")).toBe("unseen")
  await act(async () => void jest.advanceTimersByTime(SETTLE_MS - 1))
  expect(live?.on("t")).toBe("unseen")
  await act(async () => void jest.advanceTimersByTime(1))
  expect(live?.on("t")).toEqual(ONE)
  await render(undefined)
  expect(live?.on("t")).toBeUndefined()
  await act(async () => root.unmount())
})

test("a change that has been on screen for a moment needs no extra press", async () => {
  const view = await mounted({ t: ONE })
  await view.render({ t: TWO })
  await view.passes(SETTLE_MS)
  expect(await view.press("t", TWO)).toBe(true)
  await view.close()
})

test("time in a hidden window doesn't count, and coming back starts it again", async () => {
  const view = await mounted({ t: ONE })
  await show("hidden")
  await view.render({ t: TWO })
  await view.passes(SETTLE_MS * 5)
  await show("visible")
  expect(await view.press("t", TWO)).toBe(false)
  expect(await view.press("t", TWO)).toBe(true)
  await view.render({ t: ONE })
  await view.passes(SETTLE_MS - 1)
  await show("hidden")
  await show("visible")
  await view.passes(SETTLE_MS - 1)
  expect(view.on("t")).toEqual(TWO)
  await view.passes(1)
  expect(view.on("t")).toEqual(ONE)
  await view.close()
})

test("a refusal that comes while the window is hidden is no look either", async () => {
  const view = await mounted({ t: ONE })
  await view.render({ t: TWO })
  await show("hidden")
  expect(await view.press("t", TWO)).toBe(false)
  await show("visible")
  expect(await view.press("t", TWO)).toBe(false)
  expect(await view.press("t", TWO)).toBe(true)
  await view.close()
})

test("a task that leaves a list and comes back changed starts as unseen", async () => {
  for (const state of ["hidden", "visible"] as const) {
    const view = await mounted({ t: ONE }, "unseen")
    await show(state)
    await view.render({})
    await view.passes(SETTLE_MS * 2)
    await view.render({ t: TWO })
    if (state === "hidden") await view.passes(SETTLE_MS * 2)
    await show("visible")
    expect(await view.press("t", TWO)).toBe(false)
    expect(await view.press("t", TWO)).toBe(true)
    await view.close()
  }
})

test("a new row in a list counts after a moment, what was there at the start at once", async () => {
  const view = await mounted({ t: ONE }, "unseen")
  expect(view.on("t")).toEqual(ONE)
  await view.render({ t: ONE, u: TWO })
  expect(view.on("u")).toBe("unseen")
  await view.passes(SETTLE_MS)
  expect(view.on("u")).toEqual(TWO)
  await view.close()
})

test("a screen that opens in a hidden window has shown nothing yet", async () => {
  await show("hidden")
  const view = await mounted({ t: ONE })
  expect(view.on("t")).toBe("unseen")
  await view.render({ v: ONE })
  await show("visible")
  expect(await view.press("v", ONE)).toBe(false)
  expect(await view.press("v", ONE)).toBe(true)
  await view.close()
})

test("a refused press on one task is no look at another", async () => {
  const view = await mounted({ t: ONE, u: ONE })
  await view.render({ t: TWO, u: TWO })
  expect(await view.press("t", TWO)).toBe(false)
  expect(await view.press("u", TWO)).toBe(false)
  expect(await view.press("t", TWO)).toBe(true)
  expect(await view.press("u", TWO)).toBe(true)
  await view.close()
})

test("a busy task doesn't hold up the others", async () => {
  const view = await mounted({ t: ONE, u: ONE })
  await view.render({ t: TWO, u: ONE })
  await view.passes(SETTLE_MS - 1)
  await view.render({ t: TWO, u: TWO })
  await view.passes(1)
  expect(view.on("t")).toEqual(TWO)
  expect(view.on("u")).toEqual(ONE)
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
