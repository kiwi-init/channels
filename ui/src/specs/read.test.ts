import { describe, expect, test } from "bun:test"
import { wrote } from "~/words"

import type { Channel, Person, Spec, Task } from "~/model"
import { alarmsOf, lineDiff, mirrorOf, namesOnce, needsYou, stageLine } from "~/specs/read"

const NOW = 1_800_000_000_000
const person = (name: string, kind: Person["kind"] = "human"): Person => ({ name, kind, owner: false, you: false, presence: "online", lastSeen: NOW, joined: NOW, messages: 0 })

const spec = (more: Partial<Spec> = {}): Spec => ({
  ask: 10,
  title: wrote("Export the board"),
  words: wrote("board as a spreadsheet please"),
  by: "maya",
  at: NOW - 60_000,
  text: wrote("# Export the board\n\n## Done when\n- [ ] a button\n- [x] the columns line up"),
  v: 11,
  edited: { by: "atlas", at: NOW - 30_000 },
  edits: 1,
  editors: ["atlas"],
  stage: "draft",
  backs: [],
  tasks: [],
  ...more,
})

const task = (more: Partial<Task> & Pick<Task, "id">): Task => ({
  title: wrote(`task ${more.id}`),
  status: "doing",
  createdBy: "atlas",
  createdAt: NOW,
  updatedAt: NOW,
  notes: [],
  rounds: [],
  history: [],
  archived: false,
  ...more,
})

const channel = (more: Partial<Channel> = {}): Channel =>
  ({
    code: "c",
    title: "c",
    youOwn: true,
    you: "jow",
    repos: [],
    rooms: [],
    directs: [],
    theirs: [],
    people: [person("jow"), person("maya"), person("atlas", "agent"), person("win", "agent")],
    nicknames: new Map(),
    messages: [],
    tasks: [],
    taskGroups: [],
    asks: [],
    connection: "live",
    ...more,
  }) as Channel

describe("a spec reads where it stands, in words a person reads", () => {
  test("a draft waits for its person; approved, it waits for an agent with its place in line", () => {
    const ready = { by: "atlas", at: NOW, v: 11 }
    expect(stageLine(channel(), spec({ canJudge: true, ready }))).toEqual({ word: "draft", tone: "tone-quiet", line: "waits for your approval" })
    expect(stageLine(channel(), spec({ ready })).line).toBe("waits for maya to approve it")
    expect(stageLine(channel(), spec({ canJudge: true }))).toEqual({ word: "draft", tone: "tone-quiet", line: "not marked ready yet" })
    expect(stageLine(channel(), spec()).line).toBe("not marked ready yet")
    expect(stageLine(channel({ free: [] }), spec({ stage: "queued", queue: 2 })).line).toBe("agents start on it soon · 2nd in line")
    expect(stageLine(channel({ free: ["win"] }), spec({ stage: "queued", queue: 1 })).line).toBe("agents start on it soon · 1 free")
    expect(stageLine(channel(), spec({ stage: "queued", planner: "win" })).line).toBe("win is planning it")
    expect(stageLine(channel(), spec({ stage: "queued", changed: true, approved: { by: "maya", at: NOW, v: 11, text: wrote("") } })).word).toBe("changed")
  })

  test("working names who's on it and how much is done", () => {
    const c = channel({ tasks: [task({ id: 1, owner: "win" }), task({ id: 2, status: "done", owner: "atlas" }), task({ id: 3, status: "done", cancelled: true })] })
    expect(stageLine(c, spec({ stage: "working", tasks: [1, 2, 3] })).line).toBe("win · 1 of 2 tasks done")
  })

  test("it needs you when you may judge it and it's a draft or a change marked ready, or delivered", () => {
    const ready = { by: "atlas", at: NOW, v: 11 }
    expect(needsYou(spec({ canJudge: true, ready }))).toBe(true)
    expect(needsYou(spec({ canJudge: true }))).toBe(false)
    expect(needsYou(spec({ ready }))).toBe(false)
    expect(needsYou(spec({ canJudge: true, stage: "working" }))).toBe(false)
    expect(needsYou(spec({ canJudge: true, stage: "working", changed: true, ready }))).toBe(true)
    expect(needsYou(spec({ canJudge: true, stage: "working", changed: true }))).toBe(false)
    expect(needsYou(spec({ canJudge: true, stage: "delivered" }))).toBe(true)
    expect(needsYou(spec({ canJudge: true, ready: { by: "atlas", at: NOW, v: 10 } }))).toBe(false)
    expect(needsYou(spec({ canJudge: true, stage: "working", changed: true, ready: { by: "atlas", at: NOW, v: 10 } }))).toBe(false)
    expect(needsYou(spec({ canJudge: true, ready, result: { verdict: "accepted", by: "jow", at: NOW } }))).toBe(false)
    expect(stageLine(channel(), spec({ canJudge: true, ready: { by: "atlas", at: NOW, v: 10 } })).line).toBe("not marked ready yet")
  })
})

describe("what changed since approval, and what happened inside", () => {
  test("a line diff keeps what stayed and marks what came and went", () => {
    expect(lineDiff("a\nb\nc", "a\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "same", text: "c" },
      { kind: "add", text: "d" },
    ])
    expect(lineDiff("- [ ] works\n- [ ] fast", "- [x] works\n- [ ] fast\n- [ ] small").map((l) => l.kind)).toEqual(["same", "same", "add"])
  })

  test("the glass breaks only for what needs a person: circling, red checks, a stuck task, a changed spec", () => {
    const c = channel({
      tasks: [
        task({ id: 1, rounds: [1, 2].map((n) => ({ n, by: "win", at: NOW, result: "rejected" as const })) }),
        task({ id: 2, updatedAt: NOW - 50 * 60_000 }),
        task({ id: 3, status: "review", pr: { repo: "r", number: 7, title: "t", url: "u", state: "open", checks: "fail" } }),
        task({ id: 4, status: "done", updatedAt: NOW - 90 * 60_000 }),
      ],
    })
    const kinds = alarmsOf(c, spec({ stage: "working", tasks: [1, 2, 3, 4], changed: true, approved: { by: "maya", at: NOW, v: 1, text: wrote("") } }), NOW).map((a) => [a.kind, a.task ?? null])
    expect(kinds).toEqual([
      ["changed", null],
      ["circling", 1],
      ["stuck", 2],
      ["red", 3],
    ])
  })

  test("a dropped spec's note names agents by nickname (#1763)", () => {
    const c = channel({ nicknames: new Map([["gentle-otter", "opus-coder"]]) })
    const line = stageLine(c, spec({ stage: "dropped", result: { verdict: "dropped", by: "maya", at: NOW, note: wrote("@gentle-otter shipped it elsewhere") } }))
    expect(line.line).toBe("@opus-coder shipped it elsewhere")
  })
})

describe("who works a spec, said once", () => {
  test("agents sharing a name are counted, not repeated", () => {
    expect(namesOnce(["Coder", "Coder", "Coordinator", "Coder"])).toBe("Coder ×3, Coordinator")
    expect(namesOnce(["win", "pixel"])).toBe("win, pixel")
    expect(namesOnce([])).toBe("")
  })
})

describe("a spec's mirror reads its why, what's out and what's open", () => {
  test("sections by heading, empty bullets and checkboxes left out", () => {
    const m = mirrorOf("# T\n\n## Why\nMaya copies it by hand.\nIt's stale by Friday.\n\n## Done when\n- [ ] a button\n\n## Out\n- Formulas\n- \n\n## Open questions\n- A `cost` column?")
    expect(m).toEqual({ why: "Maya copies it by hand. It's stale by Friday.", out: ["Formulas"], open: ["A `cost` column?"] })
  })

  test("a spec without those sections mirrors nothing", () => {
    expect(mirrorOf("just words")).toEqual({ why: "", out: [], open: [] })
  })
})
