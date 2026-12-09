import { describe, expect, test } from "bun:test"
import { wrote } from "~/words"

import type { Channel, Message, Person, Spec, Task } from "~/model"
import { indexAt, momentsOf, stepFor } from "~/specs/moments"

const NOW = 1_800_000_000_000
const min = (n: number): number => NOW - n * 60_000
const person = (name: string, kind: Person["kind"] = "human"): Person => ({ name, kind, owner: false, you: false, presence: "online", lastSeen: NOW, joined: NOW, messages: 0 })

const spec = (more: Partial<Spec> = {}): Spec => ({
  ask: 10,
  title: wrote("Drafts survive a restart"),
  words: wrote("keep my draft"),
  by: "jow",
  at: min(100),
  text: wrote("# Drafts"),
  v: 11,
  edited: { by: "atlas", at: min(100) },
  edits: 0,
  editors: [],
  stage: "working",
  approved: { by: "jow", at: min(95), v: 11, text: wrote("# Drafts") },
  backs: [],
  comments: [],
  tasks: [21],
  ...more,
})

const task: Task = {
  id: 21,
  title: wrote("Bring each draft back"),
  status: "review",
  owner: "pixel",
  createdBy: "atlas",
  createdAt: min(90),
  updatedAt: min(10),
  notes: [],
  rounds: [],
  archived: false,
  history: [
    { seq: 1, by: "atlas", at: min(90), what: "created" },
    { seq: 2, by: "pixel", at: min(80), what: "took" },
    { seq: 3, by: "pixel", at: min(10), what: "review", round: 1 },
  ],
}

const said = (seq: number, from: string, at: number, text: string, where: Message["where"]): Message => ({ seq, from, at, text: wrote(text), where })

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
    people: [person("jow"), person("atlas", "agent"), person("pixel", "agent"), person("win", "agent")],
    nicknames: new Map(),
    messages: [said(40, "pixel", min(60), "Keying drafts by place.", { kind: "task", task: 21 }), said(41, "win", min(50), "unrelated", { kind: "room", room: "general" })],
    tasks: [task],
    taskGroups: [],
    asks: [],
    connection: "live",
    turns: [
      { seq: 50, at: min(75), seat: "pixel", session: "s1", commit: null },
      { seq: 51, at: min(40), seat: "pixel", session: "s1", commit: "9f3c2ab1d2e3", branch: "kiwi/t21", harness: "claude-code", model: "opus" },
      { seq: 52, at: min(30), seat: "pixel", session: "s1", commit: null, ok: false },
      { seq: 53, at: min(35), seat: "win", session: "s2", commit: "aaaaaaa" },
      { seq: 54, at: min(5), seat: "pixel", session: "s1", commit: "bbbbbbb" },
    ],
    ...more,
  }) as Channel

describe("a spec room's timeline (T102)", () => {
  test("messages, task moves, commits and agent turns come in order, each with who did it", () => {
    const moments = momentsOf(channel(), spec())
    expect(moments.map((m) => [m.kind, m.who, m.text])).toEqual([
      ["spec", "jow", "asked: “keep my draft”"],
      ["spec", "jow", "approved the spec"],
      ["move", "atlas", "filed T21 “Bring each draft back”"],
      ["move", "pixel", "took T21"],
      ["turn", "pixel", "finished a turn"],
      ["said", "pixel", "Keying drafts by place."],
      ["commit", "pixel", "committed 9f3c2ab on kiwi/t21"],
      ["turn", "pixel", "a turn failed"],
      ["move", "pixel", "sent for review T21"],
      ["commit", "pixel", "committed bbbbbbb"],
    ])
    const commit = moments.find((m) => m.kind === "commit")!
    expect(commit).toMatchObject({ commit: "9f3c2ab1d2e3", harness: "claude-code", model: "opus", task: 21 })
    expect(moments.find((m) => m.text === "a turn failed")?.tone).toBe("tone-alert")
    expect(new Set(moments.map((m) => m.key)).size).toBe(moments.length)
  })

  test("a seat's turns count only while it works one of the spec's tasks, and the room's talk joins in", () => {
    const done: Task = { ...task, status: "done", history: [...task.history, { seq: 4, by: "pixel", at: min(20), what: "done" }] }
    const roomTalk = said(42, "jow", min(70), "Threads too, please.", { kind: "room", room: "spec-10" })
    const moments = momentsOf(channel({ tasks: [done], messages: [...channel().messages, roomTalk] }), spec({ room: "spec-10" }))
    expect(moments.some((m) => m.text === "committed bbbbbbb")).toBe(false)
    expect(moments.some((m) => m.who === "win")).toBe(false)
    expect(moments.find((m) => m.seq === 42)).toMatchObject({ kind: "said", who: "jow", text: "Threads too, please." })
  })

  test("keys move the playhead one moment, ten, or to either end, and stay inside", () => {
    expect(stepFor("ArrowRight", 3, 10)).toBe(4)
    expect(stepFor("ArrowLeft", 0, 10)).toBe(0)
    expect(stepFor("PageDown", 5, 10)).toBe(9)
    expect(stepFor("PageUp", 5, 30)).toBe(0)
    expect(stepFor("Home", 7, 10)).toBe(0)
    expect(stepFor("End", 2, 10)).toBe(9)
    expect(stepFor("x", 2, 10)).toBeNull()
  })

  test("a point on the track picks the nearest moment", () => {
    expect(indexAt(0, 5)).toBe(0)
    expect(indexAt(0.49, 5)).toBe(2)
    expect(indexAt(1.3, 5)).toBe(4)
    expect(indexAt(-1, 5)).toBe(0)
    expect(indexAt(0.5, 1)).toBe(0)
  })
})
