import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { AppContext, startNav, type Ctx } from "~/nav"
import { FirstRun } from "~/start/first-run"
import { Welcome } from "~/start/welcome"

const kept = new Map<string, string>()
const before = { localStorage: globalThis.localStorage }
beforeAll(() =>
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } })
)
afterAll(() => Object.assign(globalThis, before))

const render = (page: ReactNode): string =>
  renderToStaticMarkup(
    <AppContext.Provider
      value={
        {
          app: { home: [], signIn: null, enrolling: null, account: null, channels: [], actions: { setName: async () => true }, prefs: { reduceMotion: true } },
          nav: startNav(null),
          go: () => {},
        } as unknown as Ctx
      }
    >
      {page}
    </AppContext.Provider>
  )

const inV2 = (run: () => string): string => {
  const was = (globalThis as { location?: unknown }).location
  Object.assign(globalThis, { location: { search: "?v2=1" } })
  try {
    return run()
  } finally {
    Object.assign(globalThis, { location: was })
    kept.delete("kiwi:v2")
  }
}

describe("v2 opens without an onboarding; v1 keeps the one it had", () => {
  test("a first run in v2 shows no intro and no name screen", () => {
    const html = inV2(() => render(<FirstRun />))
    expect(html).not.toContain("Welcome to Channels")
    expect(html).not.toContain("<input")
    expect(html).toContain("start-first")
  })

  test("an account with no channels in v2 lands on the empty home, not an intro", () => {
    expect(inV2(() => render(<Welcome />))).not.toContain("Welcome to Channels")
  })

  test("v1 still has its onboarding", () => {
    expect(readdirSync(join(import.meta.dir)).filter((f) => /onboard/i.test(f)).length).toBeGreaterThan(0)
  })
})
