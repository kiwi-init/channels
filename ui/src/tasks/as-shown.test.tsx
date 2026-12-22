import { afterAll, beforeAll, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { useAsShown } from "~/tasks/as-shown"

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

async function mounted(open: boolean, now: string) {
  let shown = ""
  let look = () => {}
  const Probe = (p: { open: boolean; now: string }) => {
    const [held, again] = useAsShown(p.open, p.now)
    shown = held
    look = again
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  const render = (o: boolean, n: string) => act(async () => root.render(<Probe open={o} now={n} />))
  await render(open, now)
  return { shown: () => shown, render, look: () => act(async () => look()), close: () => act(async () => root.unmount()) }
}

test("an open dialog keeps what it showed when it opened, until the person looks again", async () => {
  const view = await mounted(false, "ann")
  await view.render(false, "bob")
  expect(view.shown()).toBe("bob")
  await view.render(true, "bob")
  await view.render(true, "cat")
  expect(view.shown()).toBe("bob")
  await view.look()
  expect(view.shown()).toBe("cat")
  await view.render(true, "dan")
  expect(view.shown()).toBe("cat")
  await view.render(false, "dan")
  expect(view.shown()).toBe("dan")
  await view.render(true, "eve")
  expect(view.shown()).toBe("eve")
  await view.close()
})

test("a card that is open from the start keeps what it first showed", async () => {
  const view = await mounted(true, "ann")
  await view.render(true, "bob")
  expect(view.shown()).toBe("ann")
  await view.close()
})
