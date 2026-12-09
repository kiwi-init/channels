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

describe("Channels opens without an onboarding, in v1 and v2", () => {
  test("a first run shows no intro and no name screen, whatever the look", () => {
    const html = render(<FirstRun />)
    expect(html).not.toContain("Welcome to Channels")
    expect(html).not.toContain("<input")
    expect(html).toContain("start-first")
  })

  test("an account with no channels lands on the empty home, not an intro", () => {
    expect(render(<Welcome />)).not.toContain("Welcome to Channels")
  })

  test("the onboarding is gone from the source", () => {
    expect(readdirSync(join(import.meta.dir)).filter((f) => /onboard/i.test(f))).toEqual([])
  })
})
