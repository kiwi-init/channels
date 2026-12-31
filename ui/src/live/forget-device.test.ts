import { afterAll, beforeEach, describe, expect, test } from "bun:test"

const g = globalThis as { window?: unknown }
const wasWindow = g.window
let keep: (code: string) => Promise<unknown> = async () => null
let forgotten: string[] = []
g.window = {
  addEventListener: () => {},
  removeEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({ relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
    onStore: () => {},
    relayUrl: "https://relay.example",
    keepAgents: (code: string) => keep(code),
    forgetDevice: async (id: string) => void forgotten.push(id),
  },
}

const wasStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
const kept = new Map<string, string>()
const storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
  getItem: (k) => kept.get(k) ?? null,
  setItem: (k, v) => void kept.set(k, v),
  removeItem: (k) => void kept.delete(k),
}
Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage })
const proofs = () => Object.keys(JSON.parse(kept.get("mc.devices.keep") ?? "{}") as object)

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
  if (wasStorage) Object.defineProperty(globalThis, "localStorage", wasStorage)
  else Reflect.deleteProperty(globalThis, "localStorage")
})
beforeEach(() => {
  forgotten = []
  kept.clear()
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

  test("one channel's refusal leaves no proof of another behind, so removing its agents keeps nobody", async () => {
    const proof = { links: [{ seq: 1 }], keep: { device: "here", agents: [{ pk: "agent", vouch: "v" }] } }
    const both = [...agents, { code: "mc2-b", pk: "other", from: "old" }]
    keep = async (code) => (code === "mc2-a" ? proof : null)
    const why = await told(
      () => makeActions().forgetDevice(["old"], both),
      () => forgotten.length > 0
    )
    expect(why).toHaveLength(1)
    expect([forgotten, proofs()]).toEqual([[], []])
    await told(
      () => makeActions().forgetDevice(["old"]),
      () => forgotten.length === 1
    )
    expect([forgotten, proofs()]).toEqual([["old"], []])
    forgotten = []
    keep = async () => proof
    await told(
      () => makeActions().forgetDevice(["old"], both),
      () => forgotten.length === 1
    )
    expect([forgotten, proofs()]).toEqual([["old"], ["mc2-a", "mc2-b"]])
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
