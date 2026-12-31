import { describe, expect, test } from "bun:test"
import { homeOf, takeTurns } from "~/home"
import type { Ask, Channel, Person, Spec, Task } from "~/model"
import { wrote } from "~/words"

const agent = (name: string, more: Partial<Person> = {}): Person => ({ name, kind: "agent", owner: false, you: false, presence: "online", lastSeen: 0, joined: 0, messages: 0, ...more })

const task = (id: number, title: string): Task => ({ id, title: wrote(title), status: "review", createdBy: "jow", createdAt: 0, updatedAt: 0, notes: [], rounds: [], archived: false })

const spec = (ask: number, title: string, v: number): Spec => ({
  ask,
  born: ask,
  title: wrote(title),
  words: wrote(""),
  by: "jow",
  at: 0,
  text: wrote(""),
  v,
  edited: { by: "lead", at: 0 },
  edits: 0,
  editors: [],
  stage: "draft",
  backs: [],
  tasks: [],
})

const channel = (more: Partial<Channel>): Channel => ({
  code: "c",
  title: "channels",
  youOwn: true,
  you: "jow",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [],
  nicknames: new Map(),
  messages: [],
  tasks: [],
  asks: [],
  connection: "live",
  ...more,
})

const question = (id: string, at: number, more: Partial<Extract<Ask, { kind: "question" }>> = {}): Ask => ({
  kind: "question",
  id,
  from: "owl",
  at,
  text: wrote(`question ${id}`),
  label: "Decision",
  options: ["A", "B"].map(wrote),
  holds: [],
  ...more,
})

describe("homeOf", () => {
  test("names the lead by nickname", () => {
    const h = homeOf(
      channel({
        lead: "owl",
        nicknames: new Map([["owl", "lead"]]),
        people: [
          agent("owl", { activity: { state: "working" } }),
          agent("mole", { activity: { state: "working" }, presence: "offline" }),
          agent("lemur"),
          agent("gone", { activity: { state: "working" }, left: true }),
        ],
      })
    )
    expect(h.lead).toBe("owl")
    expect(h.leadName).toBe("lead")
  })

  test("lists open asks oldest first, decisions holding nothing among them, and drops answered asks and idle plain questions", () => {
    const h = homeOf(
      channel({
        asks: [
          question("2", 20),
          question("1", 10),
          question("3", 5, { answer: { text: wrote("A"), by: "jow", at: 30 } }),
          question("4", 1, { idle: true }),
          question("5", 2, { idle: true, plain: true }),
        ],
      })
    )
    expect(h.asks.map((a) => a.id)).toEqual(["4", "1", "2"])
    expect(h.asks[0]?.act).toEqual({
      kind: "options",
      options: [
        { shown: "A", answer: "A" },
        { shown: "B", answer: "B" },
      ],
    })
  })

  test("an ask and its options name agents by nickname, while answering sends the option as written (#1763)", () => {
    const ask = question("1", 1, { text: wrote("Should @gentle-otter take T4?"), options: ["@gentle-otter takes it", "Not yet"].map(wrote) })
    const h = homeOf(channel({ asks: [ask], nicknames: new Map([["gentle-otter", "lead"]]) }))
    expect(h.asks[0]?.text).toBe("Should @lead take T4?")
    expect(h.asks[0]?.act).toEqual({
      kind: "options",
      options: [
        { shown: "@lead takes it", answer: "@gentle-otter takes it" },
        { shown: "Not yet", answer: "Not yet" },
      ],
    })
  })

  test("sends irreversible, stepped and long-choice questions to the channel instead of answering them here", () => {
    const h = homeOf(
      channel({
        asks: [question("1", 1, { irreversible: true }), question("2", 2, { options: ["a", "b", "c", "d", "e"].map(wrote) }), question("3", 3, { options: [] })],
      })
    )
    expect(h.asks.map((a) => a.act.kind)).toEqual(["open", "open", "open"])
  })

  test("approves a spec by the text it shows and a review by its task", () => {
    const h = homeOf(
      channel({
        specs: [spec(55, "Home steers every channel", 90)],
        tasks: [{ ...task(94, "Home: one command bar"), rounds: [{ n: 2, by: "mole", at: 1, commit: "abc1234", result: "open" }] }],
        asks: [
          { kind: "spec", id: "s55", at: 1, ask: 55, why: "approve" },
          { kind: "review", id: "r94", at: 2, from: "mole", task: 94 },
          { kind: "spec", id: "s56", at: 3, ask: 56, why: "result" },
        ],
      })
    )
    expect(h.asks.map((a) => a.what)).toEqual(["Approve spec #55", "Review T94", "Spec #56 is done: check it"])
    expect(h.asks.map((a) => a.text)).toEqual(["Home steers every channel", "Home: one command bar", "Spec #56"])
    expect(h.asks.map((a) => a.act)).toEqual([{ kind: "approve-spec", spec: { ask: 55, born: 55, text: wrote("") } }, { kind: "approve-task", task: 94 }, { kind: "open" }])
  })

  test("a review carries the owner and round the task showed, so a late press can be told apart", () => {
    const on = { seen: 12, round: 2, at: "abc" }
    const h = homeOf(channel({ tasks: [{ ...task(94, "Home"), owner: "mole", onScreen: on }], asks: [{ kind: "review", id: "r94", at: 2, from: "mole", task: 94 }] }))
    expect(h.asks[0]?.act).toEqual({ kind: "approve-task", task: 94, on })
    expect(h.asks[0]?.what).toBe("Review T94 · mole · round 2 at abc")
  })

  test("a spec to approve names agents by nickname in its title (#1763)", () => {
    const h = homeOf(
      channel({ nicknames: new Map([["gentle-otter", "lead"]]), specs: [spec(55, "Pair @gentle-otter with the relay", 1)], asks: [{ kind: "spec", id: "s55", at: 1, ask: 55, why: "approve" }] })
    )
    expect(h.asks[0]?.text).toBe("Pair @lead with the relay")
  })

  test("says who wants to run what, and allows only what may be allowed", () => {
    const perm = (id: string, canAllow: boolean): Ask => ({
      kind: "permission",
      id,
      from: "win",
      at: 1,
      canAllow,
      canDeny: true,
      tool: "Bash",
      title: "wants to run a command",
      code: "bun test",
      notes: [],
    })
    const h = homeOf(channel({ asks: [perm("p1", true), perm("p2", false)] }))
    expect(h.asks.map((a) => [a.what, a.text])).toEqual([
      ["win wants to run a command", "bun test"],
      ["win wants to run a command", "bun test"],
    ])
    expect(h.asks.map((a) => a.act.kind)).toEqual(["allow", "open"])
  })

  test("never lets someone in from Home", () => {
    const h = homeOf(channel({ asks: [{ kind: "join", id: "j1", at: 1, name: "pero", who: "agent", code: "123-456" }] }))
    expect(h.asks[0]).toEqual({ id: "j1", at: 1, what: "Wants to join", text: "pero", act: { kind: "open" } })
  })

  test("a long ask reads in full up to its clip, not cut at a line's width", () => {
    const long = "word ".repeat(50).trim()
    const h = homeOf(channel({ asks: [question("1", 1, { text: wrote(long) })] }))
    expect(h.asks[0]?.text).toBe(long)
  })

  test("counts today's done", () => {
    const doing = (id: number, more: Partial<Task> = {}): Task => ({ ...task(id, `task ${id}`), status: "doing", history: [], updatedAt: id, ...more })
    const h = homeOf(
      channel({
        nicknames: new Map([["fern", "Fern"]]),
        people: [agent("fern", { activity: { state: "working", tool: "Bash" } }), agent("moss")],
        tasks: [
          doing(1, { owner: "fern" }),
          doing(2, { owner: "moss", stage: "proving", pr: { repo: "r", number: 7, title: "", url: "", state: "open", checks: "running", ticks: { passed: 1, running: 2, failed: [] } } }),
          doing(3, { stage: "red", pr: { repo: "r", number: 8, title: "", url: "", state: "open", checks: "fail", ticks: { passed: 1, running: 0, failed: ["unit"] } } }),
          doing(4),
          doing(5, { status: "done", updatedAt: Date.now() }),
          doing(6, { archived: true }),
        ],
      })
    )
    expect(h.doneToday).toBe(1)
  })

  test("lists every agent, working first, with the task it has and what it's doing, and counts red checks", () => {
    const doing = (id: number, more: Partial<Task> = {}): Task => ({ ...task(id, `task ${id}`), status: "doing", history: [], updatedAt: id, ...more })
    const h = homeOf(
      channel({
        nicknames: new Map([["fern", "Fern"]]),
        people: [
          agent("moss"),
          agent("zed", { presence: "offline", activity: { state: "working", tool: "Bash" } }),
          agent("fern", { activity: { state: "working", tool: "Bash", since: 5 } }),
          agent("ivy", { activity: { state: "waiting" } }),
          agent("old", { left: true }),
          { ...agent("me"), you: true },
        ],
        tasks: [
          doing(1, { owner: "fern" }),
          doing(2, { owner: "fern", updatedAt: 9, stage: "red", pr: { repo: "r", number: 8, title: "", url: "", state: "open", checks: "fail", ticks: { passed: 0, running: 0, failed: ["unit"] } } }),
          doing(3, { owner: "moss", status: "done" }),
        ],
      })
    )
    expect(h.agents.map((a) => a.person.name)).toEqual(["fern", "ivy", "moss", "zed"])
    expect(h.agents.map((a) => ({ name: a.name, nick: a.nick, state: a.state, doing: a.doing, ...(a.since ? { since: a.since } : {}), task: a.task }))).toEqual([
      { name: "fern", nick: "Fern", state: "working", doing: "running Bash", since: 5, task: { id: 2, title: "task 2" } },
      { name: "ivy", nick: "ivy", state: "waiting", doing: "waiting for a person", task: null },
      { name: "moss", nick: "moss", state: "idle", doing: "idle", task: null },
      { name: "zed", nick: "zed", state: "away", doing: "offline", task: null },
    ])
    expect(h.red).toBe(1)
  })
})

describe("takeTurns", () => {
  test("takes one from each list in turn, so every channel's first ask shows", () => {
    expect(takeTurns([["a1", "a2", "a3"], [], ["b1"], ["c1", "c2"]])).toEqual(["a1", "b1", "c1", "a2", "c2", "a3"])
    expect(takeTurns([])).toEqual([])
  })
})

test("a channel whose history is not all in says so, so its count is not taken as final", () => {
  expect(homeOf(channel({ behind: true })).behind).toBe(true)
  expect(homeOf(channel({})).behind).toBeUndefined()
})
