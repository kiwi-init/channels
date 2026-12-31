import { afterAll, expect, mock, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})
type Step = "postList" | "postBranches" | "goneOwn"
let ran: string[] = []
let hold: { at: Step; gate: Promise<void> } | null = null
const step = (name: Step, got: unknown) => async (code: string) => {
  ran.push(`${name} ${code}`)
  if (hold?.at === name) await hold.gate
  return got
}
void mock.module("@kiwi/app/device-lists.ts", () => ({
  postList: step("postList", false),
  postBranches: step("postBranches", 0),
  goneOwn: step("goneOwn", []),
  placeList: async () => {
    ran.push("placeList")
    return []
  },
}))
void mock.module("@kiwi/channel/store.ts", () => ({ loadMember: (code: string) => ({ code }) }))
void mock.module("@kiwi/channel/channel-ops.ts", () => ({ linkOf: () => ({}) }))
void mock.module("~/live/shown", () => ({ whileShown: () => () => {} }))

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }
Reflect.set(
  globalThis,
  "window",
  Object.assign(new EventTarget(), {
    HTMLIFrameElement: class {},
    kiwi: { getSnapshot: () => ({}), onStore: () => {}, deviceNews: async () => ({ links: [], revokes: [], removed: null }) },
  })
)
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
const { useDeviceLists } = await import("~/live/devices")
const { endSignIn } = await import("~/live/sign-in")

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

const CODES = ["one", "two"]
const Lists = () => {
  useDeviceLists(CODES)
  return null
}
const whole = ["postList one", "postBranches one", "goneOwn one", "postList two", "postBranches two", "goneOwn two", "placeList"]

async function passed(at: Step | null): Promise<string[]> {
  ran = []
  const gate = Promise.withResolvers<void>()
  hold = at && { at, gate: gate.promise }
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () => {
    root.render(<Lists />)
    await Bun.sleep(5)
  })
  if (at) endSignIn()
  gate.resolve()
  await Bun.sleep(5)
  await act(async () => root.unmount())
  return ran
}

test("a pass over the device lists goes through every channel", async () => {
  expect(await passed(null)).toEqual(whole)
})

test("a pass that a sign-out interrupts sends nothing more of the old account's list", async () => {
  expect(await passed("postList")).toEqual(whole.slice(0, 1))
  expect(await passed("postBranches")).toEqual(whole.slice(0, 2))
  expect(await passed("goneOwn")).toEqual(whole.slice(0, 3))
})
