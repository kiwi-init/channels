import { afterAll, beforeEach, describe, expect, test } from "bun:test"

const g = globalThis as { window?: unknown }
const wasWindow = g.window
let keep: () => Promise<unknown> = async () => null
let forgotten: string[] = []
g.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({ relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
    onStore: () => {},
    relayUrl: "https://relay.example",
    keepAgents: () => keep(),
    forgetDevice: async (id: string) => void forgotten.push(id),
  },
}

const { makeActions } = await import("~/live/actions")
const { onAnnounce } = await import("~/kit/toasts")

const agents = [{ code: "mc2-a", pk: "agent", from: "old-runner" }]

const told = async (run: () => void, done: () => boolean): Promise<string[]> => {
  const heard: string[] = []
  const stop = onAnnounce((text, tone) => heard.push(`${tone}: ${text}`))
  run()
  const end = Date.now() + 5_000
  while (!heard.length && !done() && Date.now() < end) await Bun.sleep(5)
  stop()
  return heard
}

afterAll(() => {
  g.window = wasWindow
})
beforeEach(() => {
  forgotten = []
})

describe("forgetting a device and keeping its agents, when this computer can't keep them", () => {
  test("no proof: the device stays, the person reads why, and can still remove it with its agents", async () => {
    keep = async () => null
    const actions = makeActions()
    const why = await told(
      () => actions.forgetDevice(["old-runner", "old"], agents),
      () => forgotten.length > 0
    )
    expect(why).toEqual(["error: Couldn't forget the device: this computer isn't on your list of devices, so it can't take the agents over"])
    expect(forgotten).toEqual([])
    await told(
      () => actions.forgetDevice(["old-runner", "old"]),
      () => forgotten.length === 2
    )
    expect(forgotten).toEqual(["old-runner", "old"])
  })

  test("a refusal of the daemon reaches the person in its own words", async () => {
    keep = async () => {
      throw new Error("none of these agents has its key on this computer")
    }
    const why = await told(
      () => makeActions().forgetDevice(["old"], agents),
      () => forgotten.length > 0
    )
    expect(why).toEqual(["error: Couldn't forget the device: none of these agents has its key on this computer"])
    expect(forgotten).toEqual([])
  })
})
