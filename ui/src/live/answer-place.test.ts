import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { t } from "~/i18n/i18n"
import { onAnnounce } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { publish, type Run } from "~/live/store"
import type { Channel } from "~/model"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-jow", name: "Jow" } },
  { name: "lead", pk: "pk-lead", owner: false, at: 0, active: true, kind: "agent", sponsor: { user: "u-jow", name: "Jow" } },
]

const wire = (seq: number, from: string, more: Partial<Wire>): Wire => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: seq * 1000, kind: "msg", body: "", ...more }) as Wire

const base = [wire(1, "jow", { kind: "event", ev: { op: "room.create", id: "design", name: "design" } }), wire(2, "jow", { kind: "event", ev: { op: "task.add", title: "a task" } })]
const question = { kind: "blocking", body: "Ship it?", to: ["jow"], esc: true, choices: ["A: yes", "B: no"] } as const
const step = { kind: "blocking", body: "Sign in", to: ["jow"], esc: true, step: { why: "Only you can", needsPerson: "jow" } } as const
const actions = makeActions()

let sent: { body: string; opts: SendOptions }[]
let said: string[]
let stop: () => void

function open(kept: readonly Wire[], back: readonly Wire[] = [], stored: readonly Wire[] = []) {
  const state = fold([...base, ...kept], roster, 0)
  const run = {
    code: "c",
    roomId: "r",
    me: "jow",
    isOwner: true,
    state,
    messages: [...back, ...kept],
    roster,
    send: async (body: string, opts: SendOptions) => {
      sent.push({ body, opts })
      throw new Error("sent")
    },
    ch: {
      pk: "pk-jow",
      olderRows: async (before: number, limit: number) => ({ rows: stored.filter((m) => m.seq < before).slice(-limit), done: true }),
      openRows: async (rows: readonly Wire[]) => rows,
    },
  } as unknown as Run
  publish({ code: "c", channel: { code: "c", messages: [] } as unknown as Channel, run })
}

const over = async () => {
  for (let i = 0; i < 100 && !said.length; i++) await new Promise((r) => setTimeout(r, 5))
}

const routeOf = ({ opts }: { opts: SendOptions }) => Object.fromEntries((["room", "task", "dm", "to", "re"] as const).flatMap((k) => (opts[k] === undefined ? [] : [[k, opts[k]]])))

const press: [string, Partial<Wire>, (id: string) => void][] = [
  ["the answer to a question", question, (id) => actions.answerQuestion("c", id, "A: yes")],
  ["an overrule", question, (id) => actions.overrule("c", id, "no")],
  ["the answer to a step", step, (id) => actions.answerStep("c", id, { outcome: "done" })],
]

beforeAll(async () => {
  await Promise.all([import("~/live/rare"), import("~/live/where-is")])
})

beforeEach(() => {
  sent = []
  said = []
  stop = onAnnounce((text) => void said.push(text))
})

afterEach(() => {
  stop()
  publish(null)
})

describe("an answer from a card goes where its message is", () => {
  test.each(press)("%s in a room", async (_, ask, answer) => {
    open([wire(20, "lead", { ...ask, room: "design" })])
    answer("20")
    await over()
    expect(sent.map(routeOf)).toEqual([{ room: "design", to: ["lead"], re: [20] }])
  })

  test.each(press)("%s in #general names no room", async (_, ask, answer) => {
    open([wire(20, "lead", ask)])
    answer("20")
    await over()
    expect(sent.map(routeOf)).toEqual([{ to: ["lead"], re: [20] }])
  })

  test.each(press)("%s in a room, older than the places the app keeps", async (_, ask, answer) => {
    open([wire(20, "jow", {})], [wire(10, "lead", { ...ask, room: "design" })])
    answer("10")
    await over()
    expect(sent.map(routeOf)).toEqual([{ room: "design", to: ["lead"], re: [10] }])
  })

  test("to an old question in a task's thread or a direct one, it stays there", async () => {
    open([wire(20, "jow", {})], [wire(10, "lead", { ...question, task: 2 }), wire(11, "lead", { ...question, dm: true })])
    actions.answerQuestion("c", "10", "A: yes")
    await over()
    said = []
    actions.answerQuestion("c", "11", "A: yes")
    await over()
    expect(sent.map(routeOf)).toEqual([
      { task: 2, to: ["lead"], re: [10] },
      { dm: true, to: ["lead"], re: [11] },
    ])
  })

  test("to an old reply that names no room, it goes to the room of the message above it, read from the relay", async () => {
    open([wire(20, "jow", {})], [wire(10, "lead", { ...question, re: [9] })], [wire(9, "jow", { room: "design" })])
    actions.answerQuestion("c", "10", "A: yes")
    await over()
    expect(sent.map(routeOf)).toEqual([{ room: "design", to: ["lead"], re: [10] }])
  })

  test("nothing is sent when the message above can't be read, and the app says so", async () => {
    open([wire(20, "jow", {})], [wire(10, "lead", { ...question, re: [9] })])
    actions.answerQuestion("c", "10", "A: yes")
    await over()
    expect(sent).toEqual([])
    expect(said[0]).toContain(t("live.rare.place.unknown"))
  })
})

describe("an edit and a delete go to the room of the message", () => {
  const mine = wire(10, "jow", { body: "for the room", room: "design" })
  test.each([
    ["recent", [mine], []],
    ["older than the places the app keeps", [wire(20, "jow", {})], [mine]],
  ])("a %s message", async (_, kept, back) => {
    open(kept, back)
    actions.editMessage("c", 10, "for the room only")
    await over()
    said = []
    actions.deleteMessage("c", 10)
    await over()
    expect(sent.map((s) => s.opts.room)).toEqual(["design", "design"])
  })
})

describe("the place of a spec's request that isn't loaded", () => {
  test("is read from the relay", async () => {
    open([wire(20, "jow", {})], [], [wire(9, "jow", { room: "design" })])
    expect(await actions.placeOf("c", 9)).toEqual({ kind: "room", room: "design" })
  })

  test("is unknown when it can't be read, and the app says so", async () => {
    open([wire(20, "jow", {})])
    expect(await actions.placeOf("c", 9)).toBeNull()
    expect(said[0]).toContain(t("live.rare.place.unknown"))
  })
})
