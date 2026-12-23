import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { ChannelGone } from "@kiwi/core/client/relay-errors.ts"
import * as join from "@kiwi/channel/join.ts"
import * as seats from "@kiwi/channel/store.ts"
import { onAnnounce } from "~/kit/toasts"
import { OpenPending } from "~/live/pending"
import { OPEN_POLL_MS, waitingJoins, watchJoins } from "~/live/pending-joins"
import * as opened from "~/live/store"
import type { Channel } from "~/model"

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

const asked = (code: string): seats.PendingJoin => ({ code, identity: { name: "me", pk: "pk-me" }, requestId: `r-${code}` })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const undo: (() => void)[] = []
afterEach(() => {
  for (const back of undo.splice(0)) back()
})

describe("a pending channel", () => {
  test("a check that keeps failing is said once, on its own screen, and goes when a check works again", async () => {
    let failing = true
    const check = spyOn(join, "checkJoin").mockImplementation(async () => {
      if (failing) throw new ChannelGone("closed")
      return { code: "205-318" }
    })
    const shown: Channel["waiting"][] = []
    const publish = spyOn(opened, "publish").mockImplementation((o) => void shown.push(o?.channel.waiting))
    const toasts: string[] = []
    undo.push(
      onAnnounce((text) => toasts.push(text)),
      () => check.mockRestore(),
      () => publish.mockRestore()
    )
    const root = createRoot(container() as unknown as HTMLElement)
    const pending = asked("mc2-waiting")
    await act(async () => root.render(<OpenPending pending={pending} />))
    await act(async () => sleep(OPEN_POLL_MS + 200))
    expect(check).toHaveBeenCalledTimes(2)
    expect(toasts).toEqual([])
    expect(shown).toHaveLength(2)
    expect(shown.at(-1)).toMatchObject({ state: "waiting", problem: expect.stringContaining(new ChannelGone("closed").message) })
    failing = false
    await act(async () => sleep(OPEN_POLL_MS))
    expect(shown.at(-1)).toMatchObject({ state: "waiting", code: "205-318" })
    expect(shown.at(-1)).not.toHaveProperty("problem")
    await act(async () => root.unmount())
  }, 10_000)
})

describe("join requests that wait while another channel is open", () => {
  test("each is asked about, except the open one, which asks for itself", async () => {
    const all = [asked("a"), asked("b"), asked("c")]
    const list = spyOn(seats, "pendingChannels").mockReturnValue(all)
    const load = spyOn(seats, "loadPending").mockImplementation((code) => all.find((p) => p.code === code) ?? null)
    undo.push(
      () => list.mockRestore(),
      () => load.mockRestore()
    )
    const heard: string[] = []
    const check: typeof join.checkJoin = async (p) => {
      heard.push(p.code)
      return p.code === "a" ? "denied" : { code: null }
    }
    const stop = watchJoins(waitingJoins("b"), 5, check)
    await sleep(40)
    stop()
    const after = heard.length
    expect(heard.filter((code) => code === "a")).toHaveLength(1)
    expect(heard.filter((code) => code === "c").length).toBeGreaterThan(1)
    expect(heard).not.toContain("b")
    await sleep(20)
    expect(heard.length).toBeLessThanOrEqual(after + 1)
    list.mockReturnValue([asked("b")])
    expect(waitingJoins("b")).toBe("")
  })
})
