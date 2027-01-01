import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"

type Status = { available: boolean; signIn: boolean; account: { login: string } | null; unreachable?: true }
const takes = (login: string | null): Status => ({ available: true, signIn: true, account: login ? { login } : null })
const takesNone = (login: string | null): Status => ({ available: true, signIn: false, account: login ? { login } : null })
const away = (login: string | null): Status => ({ available: false, signIn: false, account: login ? { login } : null, unreachable: true })

const g = globalThis as { window?: unknown }
const was = g.window
let answer: (login: string | null) => Status = takesNone
let login: string | null = "octocat"
let unlinks = 0
g.window = {
  addEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({}),
    haptic: async () => {},
    onStore: () => {},
    onGithubCode: () => {},
    githubCancel: async () => {},
    githubStatus: async () => answer(login),
    githubUnlink: async () => {
      unlinks++
      login = null
      return answer(login)
    },
  },
}
const { github, githubGate, refreshGithub, takesSignIn } = await import("./account.ts")
const { unlinkGithub } = await import("./account-rare.ts")
const { canUnlink, holdUnlink } = await import("~/v2/settings-state")
const { flushHeld, settleHeld } = await import("~/v2/held")

const offered = () => canUnlink({ github: github.get() ?? undefined, ...takesSignIn(githubGate.get()) })

afterAll(() => {
  g.window = was
})
beforeEach(() => {
  githubGate.set("unknown")
  login = "octocat"
  unlinks = 0
})
afterEach(flushHeld)

describe("who is offered Unlink", () => {
  test("a relay without sign-in: yes, once it has said so", async () => {
    answer = away
    await refreshGithub()
    expect(github.get()).toEqual({ login: "octocat" })
    expect(offered()).toBe(false)
    answer = takesNone
    await refreshGithub()
    expect(offered()).toBe(true)
  })

  test("a relay that takes sign-in: no", async () => {
    answer = takes
    await refreshGithub()
    expect(github.get()).toEqual({ login: "octocat" })
    expect(offered()).toBe(false)
  })

  test("nobody linked: no", async () => {
    answer = takesNone
    login = null
    await refreshGithub()
    expect(offered()).toBe(false)
  })
})

describe("after unlinking", () => {
  test("a relay without sign-in leaves the app open", async () => {
    answer = takesNone
    await refreshGithub()
    await unlinkGithub()
    expect(github.get()).toBeNull()
    expect(githubGate.get()).toBe("off")
  })

  test("a relay that takes sign-in brings the sign-in back at once", async () => {
    answer = takes
    await refreshGithub()
    await unlinkGithub()
    expect(githubGate.get()).toBe("needed")
  })

  test("a relay known to take sign-in brings it back even when it is away just then", async () => {
    answer = takes
    await refreshGithub()
    answer = away
    await unlinkGithub()
    expect(githubGate.get()).toBe("needed")
  })

  test("a relay nobody has heard from stays unknown", async () => {
    answer = away
    await refreshGithub()
    await unlinkGithub()
    expect(githubGate.get()).toBe("unknown")
  })

  test("the relay's answer while Undo still waits: the sign-in comes once unlinking lands", async () => {
    answer = away
    await refreshGithub()
    let landed: Promise<void> = Promise.resolve()
    const held = holdUnlink({ unlinkGithub: () => void (landed = unlinkGithub()) }, "Unlinking @octocat")
    answer = takes
    await refreshGithub()
    expect(unlinks).toBe(0)
    expect(githubGate.get()).toBe("signed-in")
    settleHeld(held)
    await landed
    expect(unlinks).toBe(1)
    expect(githubGate.get()).toBe("needed")
  })
})
