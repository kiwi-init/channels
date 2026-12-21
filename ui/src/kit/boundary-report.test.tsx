import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"

import { Boundary } from "~/kit/boundary.tsx"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

const saved = {
  window: Reflect.get(globalThis, "window"),
  kiwi: Reflect.get(globalThis, "kiwi"),
  act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT"),
  error: console.error,
}
let sent: { call: string; message: string }[] = []

const hear = (call: string) => (message: string) => {
  sent.push({ call, message })
  return Promise.resolve()
}

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "kiwi", { getSnapshot: () => null, uiError: hear("uiError"), pageError: hear("pageError") })
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
  console.error = () => {}
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "kiwi", saved.kiwi)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
  console.error = saved.error
})

beforeEach(() => {
  sent = []
})

function BrokenView(): ReactNode {
  throw new Error("fold threw")
}

async function crash(tree: ReactNode): Promise<void> {
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root.render(tree))
  await act(async () => root.unmount())
}

const blank = (): ReactNode => null

describe("a boundary that catches a crash reports it", () => {
  test("a view, a panel and the quiet one each send one page error, naming their kind and the component that threw", async () => {
    await crash(
      <Boundary frame={blank} resetKey="secret-code">
        <BrokenView />
      </Boundary>
    )
    await crash(
      <Boundary panel frame={blank}>
        <BrokenView />
      </Boundary>
    )
    await crash(
      <Boundary quiet>
        <BrokenView />
      </Boundary>
    )
    expect(sent.map((s) => s.call)).toEqual(["pageError", "pageError", "pageError"])
    expect(sent.map((s) => s.message.split("\n")[0])).toEqual(["view boundary: Error: fold threw", "panel boundary: Error: fold threw", "quiet boundary: Error: fold threw"])
    for (const { message } of sent) {
      expect(message).toMatch(/\ncomponents:\n\s+at BrokenView/)
      expect(message).not.toContain("secret-code")
    }
  })

  test("the whole-app one still says the UI went down, and only that", async () => {
    await crash(
      <Boundary quiet whole>
        <BrokenView />
      </Boundary>
    )
    expect(sent.map((s) => s.call)).toEqual(["uiError"])
  })
})
