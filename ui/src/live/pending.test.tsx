import "~/i18n/en/v2"

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import { ChannelGone } from "@kiwi/core/client/relay-errors.ts"
import * as join from "@kiwi/channel/join.ts"
import type { PendingJoin } from "@kiwi/channel/store.ts"
import { t } from "~/i18n/i18n"
import { onAnnounce } from "~/kit/toasts"
import { OpenPending } from "~/live/pending"
import { OPEN_POLL_MS, watchJoins } from "~/live/pending-joins"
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

const asked = (code: string): PendingJoin => ({ code, identity: { name: "me", pk: "pk-me" }, requestId: `r-${code}` })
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
      () => publish.mockRestore(),
      () => watchJoins([])
    )
    const root = createRoot(container() as unknown as HTMLElement)
    const pending = asked("mc2-waiting")
    await act(async () => root.render(<OpenPending pending={pending} />))
    await act(async () => sleep(OPEN_POLL_MS + 200))
    expect(check).toHaveBeenCalledTimes(2)
    expect(toasts).toEqual([])
    expect(shown).toHaveLength(2)
    expect(shown.at(-1)).toMatchObject({ state: "waiting", problem: t("live.pending.check.failed") })
    failing = false
    await act(async () => sleep(OPEN_POLL_MS))
    expect(shown.at(-1)).toMatchObject({ state: "waiting", code: "205-318" })
    expect(shown.at(-1)).not.toHaveProperty("problem")
    await act(async () => root.unmount())
  }, 10_000)

  test.each([{ code: "205-318" }, "denied"] as const)("a new request for the same channel shows nothing of the old one, which had %p", async (old) => {
    let fail: (err: Error) => void = () => {}
    const check = spyOn(join, "checkJoin").mockImplementation((p) => (p.requestId === "second" ? new Promise((_, reject) => (fail = reject)) : Promise.resolve(old)))
    const shown: Channel["waiting"][] = []
    const publish = spyOn(opened, "publish").mockImplementation((o) => void shown.push(o?.channel.waiting))
    undo.push(
      () => check.mockRestore(),
      () => publish.mockRestore(),
      () => watchJoins([])
    )
    const root = createRoot(container() as unknown as HTMLElement)
    const first = asked("mc2-replaced")
    await act(async () => root.render(<OpenPending pending={first} />))
    expect(shown.at(-1)).toMatchObject(old === "denied" ? { state: "declined" } : { state: "waiting", code: "205-318" })
    await act(async () => root.render(<OpenPending pending={{ ...first, requestId: "second" }} />))
    expect(shown.at(-1)).toMatchObject({ state: "waiting", code: "" })
    await act(async () => fail(new ChannelGone("closed")))
    expect(shown.at(-1)).toMatchObject({ state: "waiting", code: "", problem: t("live.pending.check.failed") })
    await act(async () => root.unmount())
  })
})
