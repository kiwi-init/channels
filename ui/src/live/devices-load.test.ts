import { afterAll, describe, expect, test } from "bun:test"

type Row = { id: string; label: string; os: string; as: "computer"; until: number; thisOne: boolean }
const g = globalThis as { window?: unknown }
const was = g.window
const answers: ((rows: Row[]) => void)[] = []
g.window = {
  addEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({}),
    onStore: () => {},
    devices: () => new Promise<Row[]>((ok) => answers.push(ok)),
  },
}
const { devices } = await import("./account.ts")

afterAll(() => {
  g.window = was
})

const row = (id: string): Row => ({ id, label: id, os: "mac", as: "computer", until: 1, thisOne: false })

describe("the device list", () => {
  test("an older load that answers last doesn't bring back a forgotten computer", async () => {
    const before = devices.load()
    const after = devices.load()
    answers[1]!([row("laptop")])
    await after
    answers[0]!([row("laptop"), row("forgotten")])
    await before
    expect(devices.get()?.map((d) => d.id)).toEqual(["laptop"])
  })

  test("a newer load still shows once the one before it answered", async () => {
    answers.length = 0
    const first = devices.load()
    const second = devices.load()
    answers[0]!([row("a")])
    await first
    answers[1]!([row("a"), row("b")])
    await second
    expect(devices.get()?.map((d) => d.id)).toEqual(["a", "b"])
  })
})
