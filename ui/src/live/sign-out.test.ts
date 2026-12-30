import { afterAll, beforeEach, describe, expect, test } from "bun:test"

import type { DeviceNewsView, EnrollAskView, GithubStatus } from "../../../desktop/src/bridge.ts"
import type { Usage } from "~/model"

const g = globalThis as { window?: unknown }
const was = g.window
let signOuts = 0
let statusCalls = 0
let status: GithubStatus = { available: true, signIn: true, account: null }
let deviceRows: { id: string; label: string; os: string; as: "desktop"; approve: boolean; until: number; thisOne: boolean }[] | null = []
let enrollAskView: EnrollAskView | null = null
const kiwi: Record<string, unknown> = {
  getSnapshot: () => ({ relayUrl: "https://relay.example", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
  onStore: () => {},
  onGithubCode: () => () => {},
  githubStatus: async () => {
    statusCalls++
    return status
  },
  githubCancel: async () => {},
  signOut: async () => {
    signOuts++
    status = { ...status, account: null }
  },
  devices: async () => deviceRows,
  enrollPoll: async () => enrollAskView,
}
g.window = { addEventListener: () => {}, removeEventListener: () => {}, kiwi }

const { devices, enrollAsk, github, githubBusy, githubCode, githubGate } = await import("./account")
const { signOut } = await import("./account-rare")
const { deviceNews } = await import("./devices")
const { clearUsage, loadUsage, usageNow } = await import("~/usage/store")

afterAll(() => {
  g.window = was
})

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}
const usage: Usage = { plan: "free", blocked: false, used: 1, limit: 10, channels: 1, resetsAt: 1, upgradeUrl: null }

beforeEach(() => {
  signOuts = 0
  statusCalls = 0
  status = { available: true, signIn: true, account: { login: "octocat", id: 1, at: 1 } }
  deviceRows = []
  enrollAskView = null
  github.set(null)
  githubCode.set(null)
  githubBusy.set(null)
  githubGate.set("unknown")
  deviceNews.set(null)
  clearUsage()
})

describe("signing out resets the renderer's account state", () => {
  test("the account, devices, asks, and usage are cleared and sign-in is needed again", async () => {
    github.set({ login: "octocat" })
    githubCode.set({ code: "ABCD-1234", url: "https://github.com/login/device" })
    githubBusy.set("stuck")
    githubGate.set("signed-in")
    deviceRows = [{ id: "d1", label: "Laptop", os: "macOS", as: "desktop", approve: true, until: 1, thisOne: false }]
    await devices.load()
    expect(devices.get()).toHaveLength(1)
    const news: DeviceNewsView = { links: [], revokes: [], removed: null }
    deviceNews.set(news)
    enrollAskView = { id: "ask-1", label: "Phone", os: "iOS", as: "phone", at: 1, stage: "new", fingerprint: null }
    await enrollAsk.check()
    expect(enrollAsk.get()).toMatchObject({ id: "ask-1" })
    loadUsage(async () => usage)
    await settle()
    expect(usageNow()).not.toBeNull()
    await signOut()
    expect(signOuts).toBe(1)
    expect(github.get()).toBeNull()
    expect(githubCode.get()).toBeNull()
    expect(githubBusy.get()).toBeNull()
    expect(githubGate.get()).toBe("needed")
    expect(devices.get()).toBeNull()
    expect(deviceNews.get()).toBeNull()
    expect(enrollAsk.get()).toBeNull()
    expect(usageNow()).toBeNull()
  })

  test("on a relay that doesn't take GitHub sign-in, the app is asked again and stays off", async () => {
    githubGate.set("off")
    status = { available: false, signIn: false, account: null }
    await signOut()
    expect(signOuts).toBe(1)
    expect(statusCalls).toBe(1)
    expect(githubGate.get()).toBe("off")
  })
})
