import { afterAll, beforeEach, describe, expect, test } from "bun:test"

import type { EnrollAsk, Usage } from "~/model"

type Status = { available: boolean; signIn: boolean; account: { login: string } | null; unreachable?: true }
type Row = { id: string; label: string; os: string; as: "computer"; until: number; thisOne: boolean }
const row = (id: string): Row => ({ id, label: id, os: "mac", as: "computer", until: 1, thisOne: false })

const g = globalThis as { window?: unknown }
const was = g.window
let login: string | null = null
let relay: Omit<Status, "account"> = { available: true, signIn: true }
let ask: () => Promise<Status> = async () => status()
let poll: () => Promise<EnrollAsk | null> = async () => null
let begin: () => Promise<void> = async () => {}
let keep: () => Promise<unknown> = async () => null
let rows: () => Promise<Row[] | null> = async () => null
const status = (): Status => ({ ...relay, account: login ? { login } : null })
g.window = {
  addEventListener: () => {},
  kiwi: {
    getSnapshot: () => ({}),
    onStore: () => {},
    onGithubCode: () => {},
    githubCancel: async () => {},
    githubStatus: () => ask(),
    githubUnlink: async () => {
      login = null
      return status()
    },
    githubLink: async () => status(),
    devices: () => rows(),
    enrollPoll: () => poll(),
    enrollBegin: () => begin(),
    enrollKeep: () => keep(),
    enrollStatus: async () => ({ stage: "asking" }),
    signOut: async () => {
      login = null
    },
  },
}
const { devices, enrollAsk, enrollingNow, github, selfEnroll, githubGate, refreshGithub } = await import("./account.ts")
const { enrollBegin, enrollKeep, linkGithub, signOut, unlinkGithub } = await import("./account-rare.ts")
const { loadUsage, usageNow } = await import("~/usage/store")

const usageOf = (channels: number): Usage => ({ plan: "free", blocked: false, used: 1, limit: 10, channels, resetsAt: 1, upgradeUrl: null })

afterAll(() => {
  g.window = was
})
beforeEach(async () => {
  relay = { available: true, signIn: true }
  ask = async () => status()
  login = "ada"
  githubGate.set("unknown")
  await refreshGithub()
  rows = async () => [row("ada-laptop")]
  await devices.load()
  loadUsage(async () => usageOf(3), true)
  await Bun.sleep(0)
})

describe("signing out", () => {
  test("the page shows nobody signed in at once: no name, no devices, no usage", async () => {
    expect([github.get()?.login, githubGate.get(), devices.get()?.length, usageNow()?.checkedAt !== undefined]).toEqual(["ada", "signed-in", 1, true])
    await signOut()
    expect([github.get(), githubGate.get(), devices.get(), usageNow()]).toEqual([null, "needed", null, null])
  })

  test("unlinking GitHub does the same", async () => {
    await unlinkGithub()
    expect([github.get(), githubGate.get(), devices.get(), usageNow()]).toEqual([null, "needed", null, null])
  })

  test("the same while the relay is away", async () => {
    relay = { available: false, signIn: false, unreachable: true }
    await signOut()
    expect([github.get(), githubGate.get()]).toEqual([null, "needed"])
  })

  test("the same when the app can't say who is linked, or takes long to", async () => {
    ask = () => Promise.reject(new Error("no answer"))
    await signOut()
    expect([github.get(), githubGate.get()]).toEqual([null, "needed"])

    login = "ada"
    await linkGithub()
    let answer: () => void = () => {}
    ask = () => new Promise((ok) => (answer = () => ok(status())))
    const leaving = signOut()
    await Bun.sleep(5)
    expect([github.get(), githubGate.get(), devices.get()]).toEqual([null, "needed", null])
    answer()
    await leaving
    expect(github.get()).toBeNull()
  })

  test("answers asked for before it don't come back after it", async () => {
    let list: (r: Row[]) => void = () => {}
    let used: (u: Usage) => void = () => {}
    rows = () => new Promise((ok) => (list = ok))
    const loading = devices.load()
    loadUsage(() => new Promise((ok) => (used = ok)), true)
    await signOut()
    loadUsage(async () => usageOf(1))
    await Bun.sleep(0)
    expect(usageNow()?.channels).toBe(1)
    list([row("ada-laptop")])
    used(usageOf(3))
    await loading
    await Bun.sleep(0)
    expect([devices.get(), usageNow()?.channels]).toEqual([null, 1])
  })

  test("a device request or an error held back until the next account polls never shows", async () => {
    const wants: EnrollAsk = { id: "ada-phone", label: "ada-phone", os: "iOS", as: "phone", at: 1, stage: "new", fingerprint: null }
    const ends: ((ok: (r: EnrollAsk | null) => void, no: (e: Error) => void) => void)[] = [(ok) => ok(wants), (_, no) => no(new Error("ada's relay error"))]
    for (const end of ends) {
      const held: (() => void)[] = []
      const shown: unknown[] = []
      poll = () => new Promise((ok, no) => held.push(() => end(ok, no)))
      const stop = enrollAsk.subscribe(() => shown.push(enrollAsk.get()))
      void enrollAsk.check()
      await Bun.sleep(0)
      poll = () => new Promise(() => {})
      login = "ada"
      await signOut()
      login = "grace"
      await linkGithub()
      void enrollAsk.check()
      for (const free of held) free()
      await Bun.sleep(0)
      expect([enrollAsk.get(), shown]).toEqual([null, []])
      stop()
      poll = async () => null
      enrollAsk.clear()
      await enrollAsk.check()
    }
  })

  test("a request to become one of the account's devices ends too", async () => {
    await enrollBegin(
      async () => {},
      () => {}
    )
    expect(enrollingNow()).toEqual({ stage: "asking" })
    await signOut()
    expect(enrollingNow()).toBeNull()
  })

  test("what the desktop answers to that request after the sign-out joins no channel and starts nothing", async () => {
    const joined: unknown[] = []
    const ask = () =>
      enrollBegin(
        async () => {},
        (d) => void joined.push(d)
      )
    let free: (v?: unknown) => void = () => {}
    begin = () => new Promise((ok) => (free = () => ok()))
    const beginning = ask()
    await Bun.sleep(0)
    await signOut()
    free()
    await beginning
    expect(enrollingNow()).toBeNull()

    begin = async () => {}
    await ask()
    selfEnroll.set({ stage: "check", person: { name: "Ada", fingerprint: "f" } })
    const granted = { stage: "done", person: { name: "Ada" }, channels: [{ label: "general", code: "mc2-code" }] }
    keep = () => new Promise((ok) => (free = () => ok(granted)))
    const keeping = enrollKeep()
    await signOut()
    free()
    await keeping
    expect(joined).toEqual([])

    await ask()
    selfEnroll.set({ stage: "check", person: { name: "Ada", fingerprint: "f" } })
    keep = async () => granted
    await enrollKeep()
    expect(joined).toEqual([granted])
  })

  test("who was linked, asked before the sign-out, doesn't come back after it", async () => {
    const before = status()
    let answer: () => void = () => {}
    ask = () => new Promise((ok) => (answer = () => ok(before)))
    const asking = refreshGithub()
    ask = async () => status()
    await signOut()
    answer()
    await asking
    expect([github.get(), githubGate.get()]).toEqual([null, "needed"])
  })

  test("another account that signs in next shows only its own", async () => {
    await signOut()
    login = "grace"
    await linkGithub()
    expect([github.get()?.login, githubGate.get(), devices.get()]).toEqual(["grace", "signed-in", null])
    rows = async () => [row("grace-desktop")]
    await devices.load()
    expect(devices.get()?.map((d) => d.id)).toEqual(["grace-desktop"])
  })

  test("a relay without sign-in stays open", async () => {
    relay = { available: true, signIn: false }
    await refreshGithub()
    await signOut()
    expect(githubGate.get()).toBe("off")
  })
})
