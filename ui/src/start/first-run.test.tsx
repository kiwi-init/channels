import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { ReactNode } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"

import { t } from "~/i18n/i18n"
import type { GithubSignIn } from "~/model"
import { AppContext, startNav, type Ctx } from "~/nav"
import { FirstRun } from "~/start/first-run"
import { Welcome } from "~/start/welcome"

const kept = new Map<string, string>()
const before = { localStorage: globalThis.localStorage }
beforeAll(() =>
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } })
)
afterAll(() => Object.assign(globalThis, before))

const page = (shown: ReactNode, app: object = {}) => (
  <AppContext.Provider
    value={
      {
        app: { home: [], signIn: null, enrolling: null, account: null, channels: [], actions: { setName: async () => true }, prefs: { reduceMotion: true }, ...app },
        nav: startNav(null),
        go: () => {},
      } as unknown as Ctx
    }
  >
    {shown}
  </AppContext.Provider>
)
const render = (shown: ReactNode): string => renderToStaticMarkup(page(shown))

describe("a first run on a relay that can't be reached", () => {
  const whole = async (signIn: GithubSignIn | null) => {
    const stream = await renderToReadableStream(page(<FirstRun />, { signIn }))
    await stream.allReady
    return new Response(stream).text()
  }

  test("waits on its own screen with a way to try again, instead of naming a person", async () => {
    const html = await whole({ stage: "unreachable" })
    expect(html).toContain(t("start.waiting.unreachable").replace("'", "&#x27;"))
    expect(html).toContain(t("start.enroll.missed.again"))
  })

  test("a relay without sign-in shows none of that", async () => {
    expect(await whole(null)).not.toContain(t("start.enroll.missed.again"))
  })
})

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
