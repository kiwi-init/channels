import { afterAll, describe, expect, test } from "bun:test"

const g = globalThis as { window?: unknown }
const wasWindow = g.window
const realFetch = globalThis.fetch
let begin = async () => {}
const kiwi: Record<string, unknown> = {
  getSnapshot: () => ({ relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
  onStore: () => {},
  relayUrl: "https://relay.example",
  enrollBegin: () => begin(),
  enrollCancel: async () => {},
}
g.window = { addEventListener: () => {}, removeEventListener: () => {}, kiwi }
globalThis.fetch = Object.assign(async () => Response.json({}), { preconnect: realFetch.preconnect })

const { makeActions } = await import("~/live/actions")
const { onAnnounce } = await import("~/kit/toasts")
const { enrollCancel } = await import("~/live/account-rare")

afterAll(() => {
  g.window = wasWindow
  globalThis.fetch = realFetch
})

describe("enrolling a second computer reports whether it started", () => {
  test("a failure resolves false and is announced", async () => {
    begin = async () => {
      throw new Error("no enrollment right now")
    }
    const heard: string[] = []
    const stop = onAnnounce((_text, tone) => heard.push(tone))
    const started = await makeActions().enrollBegin()
    stop()
    expect(started).toBe(false)
    expect(heard).toEqual(["error"])
  })

  test("a successful start resolves true", async () => {
    begin = async () => {}
    const started = await makeActions().enrollBegin()
    expect(started).toBe(true)
    await enrollCancel()
  })
})
