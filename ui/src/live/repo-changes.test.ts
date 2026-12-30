import "~/i18n/en/live"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { addRepo, removeRepo } from "~/live/manage"
import { publish, type Run } from "~/live/store"

const settled = () => new Promise((r) => setTimeout(r, 0))

const outcome = (change: Promise<void>): Promise<string> =>
  change.then(
    () => "sent",
    (err: Error) => err.message
  )

let turn = 0
let refuses: boolean
let code: string
let repos: string[]
let head: number
let events: string[][]
let relay: string[]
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
        if (refuses) throw new Error("the channel is away")
        events.push(opts.ev.repos)
        return head + events.length
      },
      ch: {
        setGithubRepos: (list: string[]) =>
          new Promise<void>((done, fail) => {
            const answer = () => {
              relay = list
              done()
            }
            github.push({ repos: list, done: answer, fail })
          }),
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
  relay = repos
  refuses = false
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
    const first = outcome(removeRepo(code, "a/one"))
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
    expect(events).toEqual([["a/three"]])
    github[1]?.done()
    await mine
    expect(relay).toEqual(["a/three"])
  })

  test("a repo somebody else adds meanwhile stays, and GitHub follows what lands later too", async () => {
    const mine = removeRepo(code, "a/one")
    await settled()
    land(20, ["a/one", "a/two", "b/new"])
    github[0]?.done()
    await settled()
    expect(events).toEqual([["a/two", "b/new"]])
    land(22, ["b/new"])
    github[1]?.done()
    await settled()
    github[2]?.done()
    await mine
    expect(relay).toEqual(["b/new"])
    expect(events).toEqual([])
  })

  test("when somebody else removed the same repo meanwhile, only GitHub is brought up to date", async () => {
    const mine = removeRepo(code, "a/one")
    await settled()
    land(20, ["a/three"])
    github[0]?.done()
    await settled()
    github[1]?.done()
    await mine
    expect(relay).toEqual(["a/three"])
    expect(events).toEqual([])
  })

  test("GitHub gets more tries when it refuses the newer list", async () => {
    const mine = removeRepo(code, "a/one")
    await settled()
    land(20, ["a/one", "a/three"])
    github[0]?.done()
    await settled()
    github[1]?.fail(new Error("GitHub is away"))
    await settled()
    github[2]?.done()
    await mine
    expect(events).toEqual([["a/three"]])
    expect(relay).toEqual(["a/three"])
  })

  test("when GitHub keeps refusing, the person is told, nothing comes back and the next change goes on", async () => {
    const mine = outcome(removeRepo(code, "a/one"))
    const next = removeRepo(code, "a/three")
    await settled()
    land(20, ["a/one", "a/three"])
    github[0]?.done()
    await settled()
    for (const at of [1, 2, 3]) {
      github[at]?.fail(new Error("GitHub is away"))
      await settled()
    }
    expect(await mine).toContain("GitHub")
    expect(events).toEqual([["a/three"]])
    await settled()
    github[4]?.done()
    await next
    expect(events).toEqual([["a/three"], []])
    expect(relay).toEqual([])
  })

  test("somebody else who keeps changing the list doesn't hold up the next change", async () => {
    const mine = outcome(removeRepo(code, "a/one"))
    const next = removeRepo(code, "a/two")
    await settled()
    const theirs = [["a/one", "a/three"], ["a/two", "a/three"], ["a/three"], ["a/two", "a/three"]]
    for (const [at, list] of theirs.entries()) {
      land(20 + at * 2, list)
      github[at]?.done()
      await settled()
    }
    expect(await mine).toContain("GitHub")
    await settled()
    github[4]?.done()
    await next
    expect(events).toEqual([["a/three"]])
    expect(relay).toEqual(["a/three"])
  })

  test("when the channel doesn't take the change, GitHub gets the channel's list back", async () => {
    refuses = true
    const mine = outcome(removeRepo(code, "a/one"))
    await settled()
    github[0]?.done()
    await settled()
    github[1]?.done()
    expect(await mine).toBe("the channel is away")
    expect(relay).toEqual(["a/one", "a/two", "a/three"])
  })

  test("removing a repo that is already gone sends nothing", async () => {
    await removeRepo(code, "a/gone")
    expect(github).toEqual([])
    expect(events).toEqual([])
  })
})
