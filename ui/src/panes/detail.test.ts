import { describe, expect, test } from "bun:test"

import type { Channel, Task } from "~/model"
import { taskPage, type Ctx } from "~/panes/detail"
import { maker } from "~/panes/page"
import { wrote } from "~/words"

const baseChannel = (task: Task): Channel =>
  ({
    code: "c",
    title: "c",
    youOwn: true,
    you: "jow",
    repos: [],
    rooms: [],
    directs: [],
    theirs: [],
    people: [
      { name: "jow", kind: "human", display: "Jow", owner: true, you: true, presence: "online", lastSeen: 0, joined: 0, messages: 0 },
      { name: "gentle-otter", kind: "agent", display: "pixel", owner: false, you: false, presence: "online", lastSeen: 0, joined: 0, messages: 0 },
    ],
    nicknames: new Map([
      ["jow", "Jow"],
      ["gentle-otter", "pixel"],
    ]),
    messages: [],
    tasks: [task],
    asks: [],
    connection: "live",
  }) as unknown as Channel

const baseTask = (more: Partial<Task> = {}): Task =>
  ({
    id: 14,
    title: wrote("Redraw the channel icons"),
    status: "review",
    owner: "gentle-otter",
    createdBy: "jow",
    createdAt: 0,
    updatedAt: 0,
    notes: [],
    rounds: [],
    history: [],
    archived: false,
    ...more,
  }) as unknown as Task

const ctx = (): Ctx =>
  ({
    actions: {},
    go: () => {},
    toast: () => {},
    now: 0,
    ui: { all: false, full: new Set(), checks: false },
    setUi: () => {},
    open: () => {},
  }) as unknown as Ctx

describe("taskPage Notes dedupe and primary action", () => {
  test("hides a note when its text already appears in Activity", () => {
    const task = baseTask({
      notes: [{ by: "gentle-otter", at: 100, text: wrote("Shots are on the PR.") }],
      history: [{ seq: 1, at: 100, by: "gentle-otter", what: "review", note: wrote("  Shots are on the PR.  ") }],
    })
    const { rest } = taskPage(baseChannel(task), 14, maker("t"), ctx())
    expect(rest).not.toContain("## Notes")
    expect(rest).toContain("Shots are on the PR.")
  })

  test("shows a note not in Activity using the author's nickname, not handle", () => {
    const task = baseTask({
      notes: [{ by: "gentle-otter", at: 100, text: wrote("Kept monochrome at 20px.") }],
      history: [{ seq: 1, at: 50, by: "gentle-otter", what: "start" }],
    })
    const { rest } = taskPage(baseChannel(task), 14, maker("t"), ctx())
    expect(rest).toContain("## Notes")
    expect(rest).toContain("**pixel** Kept monochrome at 20px.")
    expect(rest).not.toContain("@gentle-otter")
  })

  test("gives primary weight only to Approve when awaiting your review verdict", () => {
    const task = baseTask({ youReview: "verdict", reviewer: "jow" })
    const { head, rest } = taskPage(baseChannel(task), 14, maker("t"), ctx())
    expect(head).not.toContain("**[Mark done]")
    expect(rest).toContain("**[Approve]")
  })
})
