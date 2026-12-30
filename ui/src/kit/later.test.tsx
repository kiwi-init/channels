import { afterAll, beforeAll, expect, test } from "bun:test"
import { act, Suspense } from "react"
import { createRoot } from "react-dom/client"

import { later, warmLater } from "~/kit/later"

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
  Reflect.set(globalThis, "window", { ...globalThis, setTimeout: (run: () => void) => run() })
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

async function drawn(warm: boolean): Promise<string[]> {
  const seen: string[] = []
  const Page = later(async () => ({ name }: { name: string }) => {
    seen.push(name)
    return null
  })
  const Wait = () => {
    seen.push("placeholder")
    return null
  }
  if (warm) warmLater()
  await new Promise((r) => setTimeout(r, 0))
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () =>
    root.render(
      <Suspense fallback={<Wait />}>
        <Page name="board" />
      </Suspense>
    )
  )
  await act(async () => root.unmount())
  return seen
}

test("a page that was fetched ahead shows at once, with no placeholder first", async () => {
  expect(await drawn(true)).toEqual(["board"])
})

test("a page nobody fetched yet shows its placeholder, then itself", async () => {
  expect(await drawn(false)).toEqual(["placeholder", "board"])
})
