import { describe, expect, test } from "bun:test"

import { sameRow } from "~/chat/message"
import type { Channel, Message, Person, PullRequest, QuestionAsk, Spec, Task } from "~/model"
import { wrote } from "~/words"

const task = (title: string, extra: Partial<Task> = {}): Task => ({
  id: 1,
  title: wrote(title),
  status: "doing",
  createdBy: "jow",
  createdAt: 0,
  updatedAt: 0,
  notes: [],
  rounds: [],
  history: [],
  archived: false,
  ...extra,
})

const pr = (extra: Partial<PullRequest> = {}): PullRequest => ({
  repo: "kiwi-init/channels",
  number: 42,
  title: "Fix chat",
  url: "https://github.com/kiwi-init/channels/pull/42",
  state: "open",
  checks: "running",
  ...extra,
})

const spec = (ask: number, extra: Partial<Spec> = {}): Spec => ({
  ask,
  title: wrote("Spec title"),
  words: null,
  by: "jow",
  at: 0,
  text: wrote("Spec body"),
  v: 1,
  edited: { by: "jow", at: 0 },
  edits: 0,
  editors: [],
  stage: "draft",
  backs: [],
  tasks: [],
  ...extra,
})

const youPerson = (readOnly = false): Person => ({
  name: "jow",
  kind: "human",
  owner: true,
  you: true,
  presence: "online",
  readOnly,
  lastSeen: 0,
  joined: 0,
  messages: 0,
})

const channel = (title: string, extra: Partial<Channel> = {}): Channel =>
  ({
    code: "c",
    title: "c",
    youOwn: true,
    you: "jow",
    repos: [],
    rooms: [],
    directs: [],
    theirs: [],
    people: [youPerson()],
    nicknames: new Map(),
    messages: [],
    tasks: [task(title)],
    asks: [],
    connection: "live",
    ...extra,
  }) as unknown as Channel

const m: Message = { seq: 1, from: "jow", at: 0, text: wrote("on it"), where: { kind: "task", task: 1 }, task: 1 }
const names = new Map<string, string>()
const chips = new Set<number>()
const row = (c: Channel, extra: Partial<Parameters<typeof sameRow>[0]> = {}) => ({ channel: c, m, compact: false, names, tasks: chips, ...extra })

describe("a message row redraws when its task chip changes (#1763)", () => {
  test("renaming the task redraws the row", () => {
    expect(sameRow(row(channel("Export the board")), row(channel("Export the board as CSV")))).toBe(false)
  })

  test("the same task title keeps the row as it is", () => {
    expect(sameRow(row(channel("Export the board")), row(channel("Export the board")))).toBe(true)
  })

  test("cancelling a task or changing its PR state or checks redraws the row (#3589)", () => {
    const base = channel("Fix chat", { tasks: [task("Fix chat", { pr: pr() })] })
    expect(sameRow(row(base), row(channel("Fix chat", { tasks: [task("Fix chat", { pr: pr(), cancelled: true })] })))).toBe(false)
    expect(sameRow(row(base), row(channel("Fix chat", { tasks: [task("Fix chat", { pr: pr({ state: "merged" }) })] })))).toBe(false)
    expect(sameRow(row(base), row(channel("Fix chat", { tasks: [task("Fix chat", { pr: pr({ checks: "pass" }) })] })))).toBe(false)
    expect(sameRow(row(base), row(channel("Fix chat", { tasks: [task("Fix chat", { pr: pr() })] })))).toBe(true)
  })
})

describe("sameRow redraws on spec, connection, older, readOnly and earlierAnswer changes (#3589)", () => {
  test("updating the message's spec redraws the row while an unrelated spec keeps it memoized", () => {
    const s1 = spec(1, { stage: "draft" })
    const s1Next = spec(1, { stage: "working" })
    const s2 = spec(2, { stage: "draft" })
    const s2Next = spec(2, { stage: "working" })
    expect(sameRow(row(channel("T", { specs: [s1] })), row(channel("T", { specs: [s1Next] })))).toBe(false)
    expect(sameRow(row(channel("T", { specs: [s1, s2] })), row(channel("T", { specs: [s1, s2Next] })))).toBe(true)
  })

  test("changing channel connection, older flag, or you.readOnly redraws the row", () => {
    const base = channel("T")
    expect(sameRow(row(base), row(channel("T", { connection: "reconnecting" })))).toBe(false)
    expect(sameRow(row(base, { older: false }), row(base, { older: true }))).toBe(false)
    expect(sameRow(row(base), row(channel("T", { people: [youPerson(true)] })))).toBe(false)
  })

  test("answering another question on the same task redraws an open QuestionCard row", () => {
    const openAsk: QuestionAsk = { kind: "question", id: "q2", from: "agent", at: 20, text: wrote("Ship?"), label: "Ship?", options: [wrote("Yes")], holds: [], task: 1 }
    const earlierUnanswered: QuestionAsk = { kind: "question", id: "q1", from: "agent", at: 10, text: wrote("Mode?"), label: "Mode?", options: [wrote("Fast")], holds: [], task: 1 }
    const earlierAnswered: QuestionAsk = { ...earlierUnanswered, answer: { by: "jow", at: 15, text: wrote("Fast"), shownIn: "card" } }
    const unrelatedAnswered: QuestionAsk = {
      kind: "question",
      id: "q3",
      from: "agent",
      at: 12,
      text: wrote("Other?"),
      label: "Other?",
      options: [],
      holds: [],
      task: 99,
      answer: { by: "jow", at: 16, text: wrote("Ok"), shownIn: "card" },
    }
    const askMsg: Message = { ...m, ask: "q2" }
    const before = channel("T", { asks: [earlierUnanswered, openAsk] })
    const after = channel("T", { asks: [earlierAnswered, openAsk] })
    const unrelated = channel("T", { asks: [earlierUnanswered, openAsk, unrelatedAnswered] })
    expect(sameRow(row(before, { m: askMsg }), row(after, { m: askMsg }))).toBe(false)
    expect(sameRow(row(before, { m: askMsg }), row(unrelated, { m: askMsg }))).toBe(true)
  })
})
