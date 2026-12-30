import "~/i18n/en/live"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { addRepo, removeRepo } from "~/live/manage"
import { onAnnounce } from "~/kit/toasts"
import { attempt } from "~/live/run"
import { publish, type Run } from "~/live/store"

const settled = () => new Promise((r) => setTimeout(r, 0))

const outcome = (change: Promise<void>): Promise<string> =>
  change.then(
    () => "sent",
    (err: Error) => err.message
  )

let turn = 0
let refuses: boolean
let keeps: boolean
let said: string[]
let stop = () => {}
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
        setRepos: async () => {
          if (!keeps) throw new Error("the relay is away")
        },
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
  keeps = true
  said = []
  stop = onAnnounce((text) => said.push(text))
  code = `c${++turn}`
  head = 10
  events = []
  github = []
  show()
})

afterEach(() => {
  stop()
  publish(null)
})

const removing = (repo: string) => attempt("Repo not removed", () => removeRepo(code, repo))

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

  test("GitHub is asked once more when it refuses the newer list", async () => {
    removing("a/one")
    await settled()
    land(20, ["a/one", "a/three"])
    github[0]?.done()
    await settled()
    github[1]?.fail(new Error("GitHub is away"))
    await settled()
    github[2]?.done()
    await settled()
    expect(events).toEqual([["a/three"]])
    expect(relay).toEqual(["a/three"])
    expect(said).toEqual([])
  })

  test("when that fails too, the person hears that the repos are changed and GitHub is behind, and the next change repairs it", async () => {
    removing("a/one")
    await settled()
    land(20, ["a/one", "a/three", "a/four"])
    github[0]?.done()
    await settled()
    github[1]?.fail(new Error("GitHub is away"))
    await settled()
    github[2]?.fail(new Error("GitHub is away"))
    await settled()
    expect(events).toEqual([["a/three", "a/four"]])
    expect(relay).toEqual(["a/two", "a/three"])
    expect(said).toEqual(["This channel's repos are changed, but GitHub still follows an older list. The next change to the repos puts that right."])
    expect(github).toHaveLength(3)

    removing("a/three")
    await settled()
    github[3]?.done()
    await settled()
    expect(events.at(-1)).toEqual(["a/four"])
    expect(relay).toEqual(["a/four"])
    expect(said).toHaveLength(1)
  })

  test("somebody else who keeps changing the list: three tries, a message, and the next change goes on", async () => {
    removing("a/one")
    removing("a/two")
    await settled()
    const theirs = [
      ["a/one", "a/three"],
      ["a/two", "a/three"],
      ["a/two", "a/four"],
    ]
    for (const [at, list] of theirs.entries()) {
      land(20 + at * 2, list)
      github[at]?.done()
      await settled()
    }
    expect(said).toEqual(["This channel's repos are changed, but they changed too often for GitHub, which still follows an older list. The next change to the repos puts that right."])
    expect(github.map((g) => g.repos).slice(3)).toEqual([["a/four"]])
    github[3]?.done()
    await settled()
    expect(events).toEqual([["a/four"]])
    expect(relay).toEqual(["a/four"])
    expect(said).toHaveLength(1)
  })

  test("a repo that stayed is said to have stayed, and GitHub's list only when it differs", async () => {
    refuses = true
    removing("a/one")
    await settled()
    github[0]?.done()
    await settled()
    github[1]?.done()
    await settled()
    expect(said).toEqual(["Repo not removed: the channel is away"])

    removing("a/one")
    await settled()
    github[2]?.done()
    await settled()
    github[3]?.fail(new Error("GitHub is away"))
    await settled()
    github[4]?.fail(new Error("GitHub is away"))
    await settled()
    expect(said.slice(1)).toEqual(["GitHub and this channel have different repo lists now. The next change to the repos puts that right.", "Repo not removed: the channel is away"])
  })

  test("a list that can't be stored for the owner isn't said to be a repo that stayed", async () => {
    keeps = false
    removing("a/one")
    await settled()
    github[0]?.done()
    await settled()
    expect(events).toEqual([["a/two", "a/three"]])
    expect(said).toEqual([])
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
