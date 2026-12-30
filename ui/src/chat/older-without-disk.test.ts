import { afterAll, expect, test } from "bun:test"

const session = new Map<string, string>()
const was = (["localStorage", "sessionStorage"] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get: () => {
    throw new Error("SecurityError")
  },
})
Object.defineProperty(globalThis, "sessionStorage", {
  configurable: true,
  value: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => void session.set(k, v), removeItem: (k: string) => void session.delete(k) },
})
const dev = process.env.DEV
process.env.DEV = "true"
const { drafts } = await import("~/chat/drafts")
const { takeOlder } = await import("~/chat/older")

afterAll(() => {
  if (dev === undefined) delete process.env.DEV
  else process.env.DEV = dev
  for (const [name, had] of was) {
    if (had) Object.defineProperty(globalThis, name, had)
    else Reflect.deleteProperty(globalThis, name)
  }
})

test("in a window without a disk from the start, the same words typed again don't retire the session copy", async () => {
  const [same, shown] = [`c:{"kind":"room","room":"same"}:`, `c:{"kind":"room","room":"shown"}:`]
  const copy = JSON.stringify({ [same]: "half a thought", [shown]: "another one" })
  session.set("kiwi:drafts", copy)
  drafts.set(same, "half a thought")
  await takeOlder()
  expect([drafts.get(same), drafts.get(shown)]).toEqual(["half a thought", "another one"])
  expect(session.get("kiwi:drafts")).toBe(copy)
})
