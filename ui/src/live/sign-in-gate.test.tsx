import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"

import type { GithubStatus } from "../../../desktop/src/bridge.ts"
import type { GithubSignIn } from "~/model"

const container = () => ({
  nodeType: 1,
  tagName: "DIV",
  nodeName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: { addEventListener() {}, removeEventListener() {}, defaultView: { HTMLIFrameElement: class {}, document: { activeElement: null } } },
})

let answer: () => Promise<GithubStatus> = async () => ({ available: false, account: null })
let asked = 0
const saved = { window: Reflect.get(globalThis, "window"), act: Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT") }
const page = Object.assign(new EventTarget(), {
  HTMLIFrameElement: class {},
  kiwi: {
    getSnapshot: () => ({ relayUrl: "", person: null, channels: [], computers: [], phones: [], pending: [], personalities: [] }),
    onStore: () => {},
    onGithubCode: () => () => {},
    githubStatus: () => {
      asked++
      return answer()
    },
  },
})
Reflect.set(globalThis, "window", page)
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)
const { github, githubBusy, githubCode, githubGate, useGithubSignIn } = await import("~/live/account")

afterAll(() => {
  Reflect.set(globalThis, "window", saved.window)
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", saved.act)
})

beforeEach(() => {
  asked = 0
  github.set(null)
  githubCode.set(null)
  githubBusy.set(null)
  githubGate.set("unknown")
})

const unreachable: GithubStatus = { available: false, unreachable: true, account: null }
const takesSignIn: GithubStatus = { available: true, signIn: true, account: null }
const noSignIn: GithubStatus = { available: false, account: null }

async function started() {
  let shown: GithubSignIn | null = null
  const Probe = () => {
    shown = useGithubSignIn()
    return null
  }
  const root = createRoot(container() as unknown as HTMLElement)
  await act(async () => root.render(<Probe />))
  return {
    shown: () => shown,
    focus: () => act(async () => void page.dispatchEvent(new Event("focus"))),
    close: () => act(async () => root.unmount()),
  }
}

describe("the sign-in gate at the start", () => {
  test("a relay that can't be reached is not taken for one without sign-in, and the gate shows once it answers", async () => {
    answer = async () => unreachable
    const app = await started()
    expect(app.shown()).toEqual({ stage: "unreachable" })
    expect(githubGate.get()).toBe("unknown")
    answer = async () => takesSignIn
    await app.focus()
    expect(app.shown()).toEqual({ stage: "sign-in", code: null, problem: null })
    expect(asked).toBe(2)
    await app.close()
  })

  test("a call that fails counts the same", async () => {
    answer = async () => Promise.reject(new Error("no answer"))
    const app = await started()
    expect(app.shown()).toEqual({ stage: "unreachable" })
    await app.close()
  })

  test("it asks again by itself", async () => {
    answer = async () => unreachable
    const app = await started()
    answer = async () => takesSignIn
    await act(async () => new Promise((r) => setTimeout(r, 2_100)))
    expect(app.shown()).toMatchObject({ stage: "sign-in" })
    await app.close()
  })

  test("a relay without sign-in goes straight in, with one question", async () => {
    answer = async () => noSignIn
    const app = await started()
    expect(app.shown()).toBeNull()
    expect(githubGate.get()).toBe("off")
    await app.focus()
    expect(asked).toBe(1)
    await app.close()
  })

  test("once the gate is known, a relay that can't be reached later doesn't change it", async () => {
    githubGate.set("needed")
    answer = async () => unreachable
    const app = await started()
    expect(app.shown()).toMatchObject({ stage: "sign-in" })
    expect(githubGate.get()).toBe("needed")
    await app.close()
  })

  test("a lost sign-in asks for sign-in again and clears what belonged to the account", async () => {
    answer = async () => ({ available: true, signIn: true, account: { login: "octocat", id: 1, at: 1 } })
    github.set({ login: "octocat" })
    githubCode.set({ code: "ABCD-1234", url: "https://github.com/login/device" })
    githubBusy.set("something went wrong")
    githubGate.set("signed-in")
    const app = await started()
    expect(app.shown()).toEqual({ stage: "signed-in", login: "octocat" })
    await act(async () => void page.dispatchEvent(new Event("mc:sign-in-gone")))
    expect(githubGate.get()).toBe("needed")
    expect(github.get()).toBeNull()
    expect(githubCode.get()).toBeNull()
    expect(githubBusy.get()).toBeNull()
    expect(app.shown()).toEqual({ stage: "sign-in", code: null, problem: null })
    await app.close()
  })
})
