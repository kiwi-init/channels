import { afterAll, beforeEach, expect, test } from "bun:test"

type Status = { available: boolean; signIn: boolean; account: { login: string } | null }
const signedIn = (login: string): Status => ({ available: true, signIn: true, account: { login } })
const nobody: Status = { available: true, signIn: true, account: null }

const g = globalThis as { window?: unknown }
const was = g.window
const calls: string[] = []
let links: { ok: (s: Status) => void; fail: (e: Error) => void }[] = []
let linked: Status = nobody
let onCode: (c: { code: string; url: string }) => void = () => {}
const kiwi: Record<string, unknown> = {
  getSnapshot: () => ({}),
  onStore: () => {},
  onGithubCode: (cb: typeof onCode) => {
    onCode = cb
  },
  openExternal: async () => {},
  githubLink: () => {
    calls.push("link")
    return new Promise<Status>((ok, fail) => links.push({ ok, fail }))
  },
  githubStatus: async () => linked,
  githubUnlink: async () => (calls.push("unlink"), nobody),
  signOut: async () => void calls.push("signOut"),
}
const stopped = () => new Error("sign-in was stopped")
const cancel = async () => {
  calls.push("cancel")
  links.at(-1)?.fail(stopped())
}
g.window = { addEventListener: () => {}, kiwi }
const { github, githubBusy, githubCode, githubGate } = await import("./account.ts")
const { dropGithubCode, linkGithub, signOut, unlinkGithub } = await import("./account-rare.ts")

const code = (name: string) => ({ code: name, url: "https://github.com/login/device" })

afterAll(() => {
  g.window = was
})
beforeEach(async () => {
  kiwi["githubCancel"] = async () => {}
  linked = nobody
  await dropGithubCode()
  kiwi["githubCancel"] = cancel
  calls.length = 0
  links = []
})

test("cancelling the sign-in tells the app, and the stopped sign-in shows no problem", async () => {
  const linking = linkGithub()
  onCode(code("ABCD-1234"))
  expect(githubCode.get()).toEqual(code("ABCD-1234"))
  await dropGithubCode()
  await linking
  expect(calls).toEqual(["link", "cancel"])
  expect(githubCode.get()).toBeNull()
  expect(githubBusy.get()).toBeNull()
  expect(githubGate.get()).toBe("needed")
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

test("a cancelled sign-in that ends late leaves the next one's code alone and shows no problem", async () => {
  kiwi["githubCancel"] = async () => {}
  const first = linkGithub()
  await dropGithubCode()
  const second = linkGithub()
  onCode(code("NEXT-0002"))
  links[0]!.fail(stopped())
  await first
  expect(githubCode.get()).toEqual(code("NEXT-0002"))
  expect(githubBusy.get()).toBeNull()
  links[1]!.ok(signedIn("second"))
  await second
  expect(github.get()).toEqual({ login: "second" })
  expect(githubCode.get()).toBeNull()
})

test("a cancelled sign-in that succeeds late doesn't change what the next one shows", async () => {
  kiwi["githubCancel"] = async () => {}
  const first = linkGithub()
  await dropGithubCode()
  const second = linkGithub()
  onCode(code("NEXT-0002"))
  links[0]!.ok(signedIn("first"))
  await first
  expect(github.get()).toBeNull()
  expect(githubGate.get()).toBe("needed")
  expect(githubCode.get()).toEqual(code("NEXT-0002"))
  links[1]!.fail(new Error("GitHub said no"))
  await expect(second).rejects.toThrow("GitHub said no")
  expect(githubBusy.get()).toBe("GitHub said no")
})

test("a cancel that comes too late shows the account the app saved", async () => {
  const linking = linkGithub()
  kiwi["githubCancel"] = async () => {}
  linked = signedIn("octocat")
  await dropGithubCode()
  expect(github.get()).toEqual({ login: "octocat" })
  expect(githubGate.get()).toBe("signed-in")
  links[0]!.ok(linked)
  await linking
  expect(github.get()).toEqual({ login: "octocat" })
})

test("a code the app sent just before the cancel doesn't stay", async () => {
  const linking = linkGithub()
  kiwi["githubCancel"] = async () => {
    onCode(code("LATE-0001"))
    await cancel()
  }
  await dropGithubCode()
  await linking
  expect(githubCode.get()).toBeNull()
})

test("an older app can't cancel: the code goes from the page, and a sign-in approved later shows", async () => {
  delete kiwi["githubCancel"]
  const linking = linkGithub()
  onCode(code("ABCD-1234"))
  await dropGithubCode()
  expect(calls).toEqual(["link"])
  expect(githubCode.get()).toBeNull()
  linked = signedIn("octocat")
  links[0]!.ok(linked)
  await linking
  expect(github.get()).toEqual({ login: "octocat" })
})
