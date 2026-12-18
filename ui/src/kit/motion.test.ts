import { afterAll, describe, expect, test } from "bun:test"
import { motionOk } from "~/kit/motion"

const SWAPPED = ["document", "matchMedia"] as const
const saved = new Map(SWAPPED.map((name) => [name, Reflect.get(globalThis, name)]))

afterAll(() => {
  for (const [name, value] of saved) Reflect.set(globalThis, name, value)
})

const page = (setting: "reduced" | undefined, system: boolean | null) => {
  Reflect.set(globalThis, "document", { documentElement: { dataset: setting ? { motion: setting } : {} } })
  Reflect.set(globalThis, "matchMedia", system === null ? undefined : (q: string) => ({ matches: system && q === "(prefers-reduced-motion: reduce)" }))
}

describe("whether the app may move things", () => {
  test("motion is on when neither the app's setting nor the system asks for less", () => {
    page(undefined, false)
    expect(motionOk()).toBe(true)
  })

  test("the app's own Reduce motion setting stops it, whatever the system says", () => {
    page("reduced", false)
    expect(motionOk()).toBe(false)
  })

  test("the system's reduced-motion preference stops it", () => {
    page(undefined, true)
    expect(motionOk()).toBe(false)
  })

  test("a page with no matchMedia goes by the app's setting alone", () => {
    page(undefined, null)
    expect(motionOk()).toBe(true)
    page("reduced", null)
    expect(motionOk()).toBe(false)
  })
})
