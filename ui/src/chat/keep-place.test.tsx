import { afterAll, beforeAll, expect, test } from "bun:test"
import { act, useInsertionEffect, useLayoutEffect } from "react"
import { createRoot } from "react-dom/client"

import { KeepPlace } from "~/chat/keep-place"

const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }

beforeAll(() => {
  Reflect.set(globalThis, "window", globalThis)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
})

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

async function commit(from: number, during: (box: { scrollTop: number }) => void): Promise<{ seen: number; writes: number[] }> {
  let top = from
  const writes: number[] = []
  const box = {
    get scrollTop() {
      return top
    },
    set scrollTop(v: number) {
      writes.push(v)
      top = v
    },
  }
  const pull = {
    get scrollTop() {
      return top
    },
    set scrollTop(v: number) {
      top = v
    },
  }
  let seen = Number.NaN
  const Feed = ({ line }: { line: number }) => {
    useInsertionEffect(() => {
      if (line) during(pull)
    }, [line])
    useLayoutEffect(() => {
      seen = box.scrollTop
    })
    return <KeepPlace box={{ current: box as unknown as HTMLElement }} />
  }
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root.render(<Feed line={0} />))
  await act(async () => root.render(<Feed line={1} />))
  await act(async () => root.unmount())
  return { seen, writes }
}

test("a pull while a line replaces a row is undone before the feed looks at its place", async () => {
  expect(await commit(514, (box) => (box.scrollTop -= 101))).toEqual({ seen: 514, writes: [514] })
})

test("a line that pulls nothing leaves the scroll alone, so a glide goes on", async () => {
  expect(await commit(514, () => {})).toEqual({ seen: 514, writes: [] })
})
