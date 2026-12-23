import { afterAll, beforeEach, expect, test } from "bun:test"

const g = globalThis as { window?: unknown }
const was = g.window
const calls: string[] = []
let stop: (e: Error) => void = () => {}
const kiwi: Record<string, unknown> = {
  getSnapshot: () => ({}),
  onStore: () => {},
  onGithubCode: () => {},
  githubLink: () => {
    calls.push("link")
    return new Promise((_, reject) => {
      stop = reject
    })
  },
  githubUnlink: async () => (calls.push("unlink"), { available: true, account: null }),
  signOut: async () => void calls.push("signOut"),
}
const cancel = async () => {
  calls.push("cancel")
  stop(new Error("sign-in was stopped"))
}
g.window = { addEventListener: () => {}, kiwi }
const { githubBusy, githubCode } = await import("./account.ts")
const { dropGithubCode, linkGithub, signOut, unlinkGithub } = await import("./account-rare.ts")

afterAll(() => {
  g.window = was
})
beforeEach(() => {
  calls.length = 0
  kiwi["githubCancel"] = cancel
})

test("cancelling the sign-in tells the app, and the stopped sign-in shows no problem", async () => {
  const linking = linkGithub()
  githubCode.set({ code: "ABCD-1234", url: "https://github.com/login/device" })
  await dropGithubCode()
  await linking
  expect(calls).toEqual(["link", "cancel"])
  expect(githubCode.get()).toBeNull()
  expect(githubBusy.get()).toBeNull()
})

test("signing out and unlinking stop a sign-in under way first", async () => {
  const first = linkGithub()
  await signOut()
  await first
  const second = linkGithub()
  await unlinkGithub()
  await second
  expect(calls).toEqual(["link", "cancel", "signOut", "link", "cancel", "unlink"])
  expect(githubBusy.get()).toBeNull()
})

test("an older app without the call still drops the code on the page", async () => {
  delete kiwi["githubCancel"]
  githubCode.set({ code: "ABCD-1234", url: "https://github.com/login/device" })
  await dropGithubCode()
  expect(calls).toEqual([])
  expect(githubCode.get()).toBeNull()
})
