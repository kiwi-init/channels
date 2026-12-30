import "~/i18n/en/live"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { addRepo, removeRepo } from "~/live/manage"
import { publish, type Run } from "~/live/store"

const settled = () => new Promise((r) => setTimeout(r, 0))

let turn = 0
let code: string
let repos: string[]
let head: number
let events: string[][]
let github: { repos: string[]; done: () => void; fail: (why: Error) => void }[]

const show = () =>
  publish({
    code,
    channel: {} as never,
    run: {
      code,
      me: "jow",
      isOwner: true,
      state: { repos },
      messages: [{ seq: head }],
      send: async (_: string, opts: { ev: { repos: string[] } }) => {
        events.push(opts.ev.repos)
        return head + events.length
      },
      ch: {
        setGithubRepos: (list: string[]) => new Promise<void>((done, fail) => void github.push({ repos: list, done, fail })),
        setRepos: async () => {},
      },
    } as unknown as Run,
  })

const land = (seq: number, list: string[]) => {
  head = seq
  repos = list
  events = []
  show()
}

beforeEach(() => {
  repos = ["a/one", "a/two", "a/three"]
  code = `c${++turn}`
  head = 10
  events = []
  github = []
  show()
})

afterEach(() => publish(null))

describe("a channel's repos change one at a time, each from the newest confirmed list", () => {
  test("removing three while GitHub is slow never brings one back", async () => {
    const all = [removeRepo(code, "a/one"), removeRepo(code, "a/two"), removeRepo(code, "a/three")]
    await settled()
    expect(github.map((g) => g.repos)).toEqual([["a/two", "a/three"]])
    github[0]?.done()
    await settled()
    expect(github.map((g) => g.repos)).toEqual([["a/two", "a/three"], ["a/three"]])
    github[1]?.done()
    await settled()
    github[2]?.done()
    await Promise.all(all)
    expect(events).toEqual([["a/two", "a/three"], ["a/three"], []])
  })

  test("a change that fails is told to whoever asked, and the next one starts from the list as it is", async () => {
    const first = removeRepo(code, "a/one").then(
      () => "sent",
      (err: Error) => err.message
    )
    const second = removeRepo(code, "a/two")
    await settled()
    github[0]?.fail(new Error("GitHub is away"))
    expect(await first).toBe("GitHub is away")
    await settled()
    expect(github[1]?.repos).toEqual(["a/one", "a/three"])
    github[1]?.done()
    await second
    expect(events).toEqual([["a/one", "a/three"]])
  })

  test("once the channel shows the change, a list set by somebody else counts", async () => {
    const first = removeRepo(code, "a/one")
    await settled()
    github[0]?.done()
    await first
    land(20, ["b/theirs", "a/two"])
    const second = addRepo(code, " a/new ")
    await settled()
    github[1]?.done()
    await second
    expect(events).toEqual([["b/theirs", "a/two", "a/new"]])
  })

  test("a repo somebody else removes while GitHub is still answering stays removed", async () => {
    const mine = removeRepo(code, "a/one")
    await settled()
    land(20, ["a/one", "a/three"])
    github[0]?.done()
    await settled()
    expect(events).toEqual([])
    expect(github.map((g) => g.repos)).toEqual([["a/two", "a/three"], ["a/three"]])
    github[1]?.done()
    await mine
    expect(events).toEqual([["a/three"]])
  })

  test("a repo somebody else adds meanwhile stays, also when GitHub has to be asked again twice", async () => {
    const mine = removeRepo(code, "a/one")
    await settled()
    land(20, ["a/one", "a/two", "a/three", "b/new"])
    github[0]?.done()
    await settled()
    land(21, ["a/one", "b/new"])
    github[1]?.done()
    await settled()
    github[2]?.done()
    await mine
    expect(github.at(-1)?.repos).toEqual(["b/new"])
    expect(events).toEqual([["b/new"]])
  })

  test("when somebody else removed the same repo meanwhile, only GitHub is brought up to date", async () => {
    const mine = removeRepo(code, "a/one")
    await settled()
    land(20, ["a/three"])
    github[0]?.done()
    await settled()
    github[1]?.done()
    await mine
    expect(github.at(-1)?.repos).toEqual(["a/three"])
    expect(events).toEqual([])
  })

  test("when GitHub refuses the second time, nothing goes out and nothing comes back", async () => {
    const mine = removeRepo(code, "a/one").then(
      () => "sent",
      (err: Error) => err.message
    )
    await settled()
    land(20, ["a/one", "a/three"])
    github[0]?.done()
    await settled()
    github[1]?.fail(new Error("GitHub is away"))
    expect(await mine).toBe("GitHub is away")
    expect(events).toEqual([])
  })

  test("removing a repo that is already gone sends nothing", async () => {
    await removeRepo(code, "a/gone")
    expect(github).toEqual([])
    expect(events).toEqual([])
  })
})
