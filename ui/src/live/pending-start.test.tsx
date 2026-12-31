import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { forgetStarts, liveStart, noteNonce, startsOf } from "~/live/lead-pass"
import { noteStart, pendingSince, usePendingStart } from "~/live/lead-start"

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

const CODE = "mc2-pending"
beforeEach(() => forgetStarts(CODE))

async function opened() {
  let since: number | undefined
  const Probe = ({ lead, live }: { lead: string | null; live: boolean }) => {
    since = usePendingStart(CODE, lead, live)
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  return {
    since: () => since,
    show: (lead: string | null, live: boolean) => act(async () => root.render(<Probe lead={lead} live={live} />)),
    close: () => act(async () => root.unmount()),
  }
}

describe("a stored start ends when the channel has a lead", () => {
  test("after the lead joins, the start never counts as pending again, even if the lead leaves", async () => {
    noteStart(CODE, "s1", 10)
    noteNonce(CODE, "s1", "n1")
    const view = await opened()
    await view.show(null, true)
    expect(view.since()).toBe(10)
    await view.show("calm-heron", true)
    expect(pendingSince(startsOf(CODE))).toBeUndefined()
    expect(startsOf(CODE)[0]?.nonce).toBe("n1")
    await view.show(null, true)
    expect(view.since()).toBeUndefined()
    await view.close()
  })

  test("a start made while the channel already has a lead is called off", async () => {
    const view = await opened()
    await view.show("calm-heron", true)
    await act(async () => noteStart(CODE, "s2", 20))
    expect(liveStart(CODE, "s2")).toBe(false)
    await view.close()
  })

  test("a start with no lead yet stays pending, and so does one whose lead is only known from this device's copy", async () => {
    noteStart(CODE, "s3", 30)
    const view = await opened()
    await view.show(null, true)
    expect(view.since()).toBe(30)
    await view.show("calm-heron", false)
    expect(liveStart(CODE, "s3")).toBe(true)
    await view.close()
  })
})
