import "~/i18n/en/live-later"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import { NUMBERED_OPS, type Event, type Message as Wire } from "@kiwi/core/protocol.ts"
import { seenBy } from "@kiwi/core/state/assignments.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { onAnnounce } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { tasksFrom } from "~/live/map"
import { waits } from "~/live/answering"
import { publish } from "~/live/store"
import type { Actions, Seen, Task } from "~/model"
import { reasonKey, reasonNow, setReason } from "~/tasks/drafts"
import { forgetKeptWords } from "~/v2/kept-words"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "owl", pk: "pk-owl", owner: false, at: 0, active: true, kind: "agent", role: "lead" },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent" },
  { name: "mac", pk: "pk-mac", owner: false, at: 0, active: true, kind: "agent" },
]
const FIRST = "a".repeat(40)
const SECOND = "b".repeat(40)
const TASK = 2
const PLACE = { computer: "laptop", path: "/w/one", branch: null, head: FIRST }

let log: Wire[] = []
let said: { text: string; tone: string }[] = []
let before: (() => void) | undefined
let stop = () => {}
let lags = false
let onTheWay = 0
const LAND_MS = waits.land

const now = () => fold(log, roster, log.length)
const task = () => now().tasks.get(TASK)

function show(): void {
  const run = { code: "c1", me: "jow", isOwner: true, state: now(), messages: [...log], roster, send, refreshRoster: () => Promise.resolve() }
  publish({ code: "c1", channel: { code: "c1" } as never, run: run as never })
}

function put(from: string, more: Partial<SendOptions>, body = ""): number {
  const seq = log.length + 1
  log.push({ v: 1, id: `e${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, kind: "event", ops: NUMBERED_OPS, ts: seq * 1000, rts: seq * 1000, body, ...more } as Wire)
  return seq
}

const post = (from: string, ev: Event) => put(from, { kind: "event", ev })

async function send(body: string, opts: SendOptions): Promise<number> {
  before?.()
  before = undefined
  const seq = put("jow", opts, body)
  if (!lags) {
    onTheWay++
    setTimeout(() => {
      onTheWay--
      show()
    }, 1)
  }
  return seq
}

function screen(): Task {
  const found = tasksFrom(now(), new Set(), "jow", new Map(), log.length * 1000).find((x) => x.id === TASK)
  if (!found) throw new Error("no task on screen")
  return found
}

const turn = (ms = 0) => new Promise((done) => setTimeout(done, ms))

async function settle(): Promise<void> {
  await import("~/live/rare")
  do await turn()
  while (onTheWay > 0)
  if (lags) await turn(waits.land)
}

function start(numbered: boolean, state: "doing" | "review"): void {
  post("jow", { op: "numbered.set", on: numbered })
  post("owl", { op: "task.add", title: "Work", owner: "win", review: "jow" })
  if (state === "review") {
    const on = numbered ? { on: post("win", { op: "task.hold", task: TASK, on: TASK, hold: "hold-one1", place: PLACE }) } : {}
    post("win", { op: "task.update", task: TASK, state: "review", at: FIRST, ...on })
  }
  show()
}

function given(): void {
  const { numbered } = now()
  const held = task()
  if (!held) throw new Error("no task")
  post("owl", { op: "task.update", task: TASK, owner: "mac", ...(numbered === null ? {} : { seen: seenBy(numbered, held) }) })
}

function moves(): void {
  given()
  show()
}

function sentAgain(): void {
  const on = post("mac", { op: "task.hold", task: TASK, on: task()?.assigned?.seq ?? 0, hold: "hold-two2", place: PLACE })
  post("mac", { op: "task.update", task: TASK, state: "review", at: SECOND, on })
  show()
}

type Decision = { name: string; press: (a: Actions, on: Seen) => boolean; went: () => boolean }
const DECISIONS: Decision[] = [
  { name: "approve", press: (a, on) => a.approveTask("c1", TASK, true, on), went: () => task()?.state === "done" },
  { name: "send back", press: (a, on) => a.approveTask("c1", TASK, false, on, "tests"), went: () => task()?.rounds.at(-1)?.result.kind === "rejected" },
  { name: "done", press: (a, on) => a.finishTask("c1", TASK, on), went: () => task()?.state === "done" },
  { name: "cancel", press: (a, on) => a.cancelTask("c1", TASK, "not needed", on), went: () => task()?.cancelled === true },
  { name: "delete", press: (a, on) => a.deleteTask("c1", TASK, on), went: () => task() === undefined },
]

beforeEach(() => {
  log = []
  said = []
  before = undefined
  lags = false
  waits.land = LAND_MS
  stop = onAnnounce((text, tone) => void said.push({ text, tone }))
})

afterEach(() => {
  waits.land = LAND_MS
  forgetKeptWords()
  stop()
  publish(null)
})

describe("a person's decision counts for what their screen showed", () => {
  for (const d of DECISIONS) {
    test(`${d.name}: a late press sends nothing and names who has it now; after a fresh look it goes through`, async () => {
      start(true, "review")
      const old = screen().onScreen
      expect(old).toMatchObject({ round: 1, at: FIRST })
      moves()
      const length = log.length
      expect(d.press(makeActions(), old)).toBe(false)
      await settle()
      expect(log).toHaveLength(length)
      expect(d.went()).toBe(false)
      expect(said).toHaveLength(1)
      expect(said[0]).toMatchObject({ tone: "error" })
      expect(said[0]?.text).toContain("T2 was reassigned and is now with mac.")
      sentAgain()
      expect(screen().onScreen).toMatchObject({ round: 2, at: SECOND })
      expect(d.press(makeActions(), screen().onScreen)).toBe(true)
      await settle()
      expect(d.went()).toBe(true)
      expect(said.filter((s) => s.tone === "error")).toHaveLength(1)
    })

    test(`${d.name}: a change after the press and before the send sends nothing at all`, async () => {
      start(true, "review")
      expect(d.press(makeActions(), screen().onScreen)).toBe(true)
      moves()
      const length = log.length
      await settle()
      expect(log).toHaveLength(length)
      expect(d.went()).toBe(false)
      expect(said.map((s) => s.text)).toEqual([expect.stringContaining("nothing was sent. T2 was reassigned and is now with mac.")])
    })

    test(`${d.name}: a change that lands just before the decision refuses it, says so and posts nothing after`, async () => {
      start(true, "review")
      before = given
      const length = log.length
      expect(d.press(makeActions(), screen().onScreen)).toBe(true)
      await settle()
      expect(log).toHaveLength(length + 2)
      expect(now().rejected.has(length + 2)).toBe(true)
      expect(d.went()).toBe(false)
      expect(said).toHaveLength(1)
      expect(said[0]).toMatchObject({ tone: "error" })
      expect(said[0]?.text).toContain("it was sent, but the channel refused it. T2 was reassigned and is now with mac.")
    })

    test(`${d.name}: with numbering off nothing extra is sent and a late press still counts`, async () => {
      start(false, "review")
      const old = screen().onScreen
      expect(old).toBeUndefined()
      const length = log.length
      expect(d.press(makeActions(), old)).toBe(true)
      await settle()
      expect(d.went()).toBe(true)
      expect(log[length]?.ev).not.toHaveProperty("seen")
      expect(said.filter((s) => s.tone === "error")).toEqual([])
    })
  }

  test("a new round at another commit refuses the approval of the first, and says the commit", () => {
    start(true, "review")
    const old = screen().onScreen
    const on = task()?.assigned?.seq
    if (on === undefined) throw new Error("not numbered")
    post("win", { op: "task.update", task: TASK, state: "review", at: SECOND, on })
    show()
    expect(makeActions().approveTask("c1", TASK, true, old)).toBe(false)
    expect(said[0]?.text).toBe(`Not approved: nothing was sent. T2 is now in round 2 at ${SECOND.slice(0, 9)}. Check it and press again.`)
  })

  test("a refusal for another reason says that reason, and not to press again", async () => {
    post("jow", { op: "numbered.set", on: true })
    post("owl", { op: "task.add", title: "Work", owner: "win", steps: [{ words: "deploy", by: "jow" }] })
    show()
    expect(makeActions().finishTask("c1", TASK, screen().onScreen)).toBe(true)
    await settle()
    expect(task()?.state).toBe("todo")
    expect(said.map((s) => s.text)).toEqual([expect.stringContaining("it was sent, but the channel refused it. T2 lands by its step (deploy): approve it, or close it with a reason")])
    expect(said[0]?.text).not.toContain("press again")
  })

  for (const d of DECISIONS)
    test(`${d.name}: a press on something not seen yet sends nothing and says so, also when the task is gone by then`, async () => {
      start(true, "review")
      const length = log.length
      expect(d.press(makeActions(), "unseen")).toBe(false)
      expect(log).toHaveLength(length)
      expect(said.at(-1)?.text).toContain("nothing was sent. T2 has only just appeared here.")
      const { numbered } = now()
      const held = task()
      if (!held || numbered === null) throw new Error("no numbered task")
      post("jow", { op: "task.delete", task: TASK, seen: seenBy(numbered, held), round: 1, at: FIRST })
      show()
      for (const on of ["unseen", undefined] as const) {
        expect(d.press(makeActions(), on)).toBe(false)
        expect(said.at(-1)?.text).toContain("nothing was sent. T2 isn't here any more.")
      }
      expect(log).toHaveLength(length + 1)
    })

  for (const d of DECISIONS)
    test(`${d.name}: a press on something not seen yet is refused, also when numbering is turned off before it is sent`, async () => {
      start(true, "review")
      post("jow", { op: "numbered.set", on: false })
      show()
      expect(screen().onScreen).toBeUndefined()
      const length = log.length
      expect(d.press(makeActions(), "unseen")).toBe(false)
      await settle()
      expect(log).toHaveLength(length)
      expect(d.went()).toBe(false)
      expect(said.map((s) => s.text)).toEqual([expect.stringContaining("nothing was sent. T2 has only just appeared here. Check it and press again.")])
      expect(d.press(makeActions(), screen().onScreen)).toBe(true)
      await settle()
      expect(d.went()).toBe(true)
    })

  test("a screen that carries nothing is refused while numbering is on", () => {
    start(true, "doing")
    const length = log.length
    expect(makeActions().finishTask("c1", TASK, undefined)).toBe(false)
    expect(log).toHaveLength(length)
    expect(said[0]?.text).toContain("nothing was sent. T2 has only just appeared here. Check it")
  })
})

describe("a task that is gone, and a typed reason", () => {
  const gone = () => {
    const { numbered } = now()
    const held = task()
    const open = held?.rounds.at(-1)
    if (!held || numbered === null) throw new Error("no numbered task")
    post("jow", { op: "task.delete", task: TASK, seen: seenBy(numbered, held), ...(open ? { round: open.n, at: open.at } : {}) })
    expect(task()).toBeUndefined()
  }
  const REASONS = [
    { what: "send-back", press: (on: Task["onScreen"]) => makeActions().approveTask("c1", TASK, false, on, "tests are missing") },
    { what: "cancel", press: (on: Task["onScreen"]) => makeActions().cancelTask("c1", TASK, "tests are missing", on) },
  ] as const

  for (const d of DECISIONS) {
    test(`${d.name}: a delete that wins just before it says that the decision was sent and refused`, async () => {
      start(true, "review")
      before = gone
      expect(d.press(makeActions(), screen().onScreen)).toBe(true)
      await settle()
      expect(said.map((s) => s.text)).toEqual([expect.stringMatching(/: it was sent, but the channel refused it\. T2 isn't here any more\.$/)])
    })

    test(`${d.name}: on a task that is already gone it says that nothing was sent`, async () => {
      start(true, "review")
      const on = screen().onScreen
      expect(d.press(makeActions(), on)).toBe(true)
      gone()
      show()
      const length = log.length
      expect(d.press(makeActions(), on)).toBe(false)
      await settle()
      expect(log).toHaveLength(length)
      expect(said).toHaveLength(2)
      for (const s of said) expect(s.text).toMatch(/: nothing was sent\. T2 isn't here any more\.$/)
    })
  }

  for (const { what, press } of REASONS) {
    const key = reasonKey("c1", TASK, what)

    test(`${what}: the typed reason stays through a refusal by the app and by the channel, and goes once it counted`, async () => {
      start(true, "review")
      setReason(key, "tests are missing ")
      const old = screen().onScreen
      expect(press(old)).toBe(true)
      moves()
      await settle()
      expect(reasonNow(key)).toBe("tests are missing ")
      sentAgain()
      before = () => {
        const on = task()?.assigned?.seq
        if (on !== undefined) post("mac", { op: "task.update", task: TASK, state: "review", at: FIRST, on })
      }
      expect(press(screen().onScreen)).toBe(true)
      await settle()
      expect(said.at(-1)?.text).toContain("it was sent, but the channel refused it. T2 is now in round 3")
      expect(reasonNow(key)).toBe("tests are missing ")
      expect(press(screen().onScreen)).toBe(true)
      await settle()
      expect(reasonNow(key)).toBe("")
    })

    test(`${what}: a reason typed while the one before is on its way stays`, async () => {
      start(true, "review")
      setReason(key, "tests are missing")
      expect(press(screen().onScreen)).toBe(true)
      setReason(key, "and the docs")
      await settle()
      expect(reasonNow(key)).toBe("and the docs")
    })

    for (const numbered of [true, false])
      test(`${what}: with numbering ${numbered ? "on" : "off"} the reason stays while the channel hasn't shown the decision, and goes when it has`, async () => {
        start(numbered, "review")
        setReason(key, "tests are missing")
        lags = true
        waits.land = 5
        const { length } = log
        expect(press(screen().onScreen)).toBe(true)
        await settle()
        expect(reasonNow(key)).toBe("tests are missing")
        expect(said.filter((s) => s.tone === "error")).toEqual([])
        lags = false
        waits.land = LAND_MS
        log = log.slice(0, length)
        expect(press(screen().onScreen)).toBe(true)
        await settle()
        expect(reasonNow(key)).toBe("")
      })

    test(`${what}: a typed reason goes with the person who signs out, and with its channel`, () => {
      const other = reasonKey("c2", TASK, what)
      setReason(key, "tests are missing")
      setReason(other, "too early")
      forgetKeptWords("c1")
      expect([reasonNow(key), reasonNow(other)]).toEqual(["", "too early"])
      forgetKeptWords()
      expect(reasonNow(other)).toBe("")
    })
  }
})

test("with numbering off a refused send-back keeps its reason and says why", async () => {
  start(false, "review")
  const key = reasonKey("c1", TASK, "send-back")
  setReason(key, "tests are missing")
  before = () => void post("win", { op: "task.update", task: TASK, state: "review", at: SECOND })
  expect(makeActions().approveTask("c1", TASK, false, undefined, "tests are missing")).toBe(true)
  await settle()
  expect(now().rejected.size).toBe(1)
  expect(reasonNow(key)).toBe("tests are missing")
  expect(said.at(-1)).toMatchObject({ tone: "error" })
  expect(said.at(-1)?.text).toContain("it was sent, but the channel refused it.")
})

describe("a landing step and closing without landing", () => {
  const landing = (steps = [{ words: "deploy", by: "jow" }]) => {
    post("jow", { op: "numbered.set", on: true })
    post("owl", { op: "task.add", title: "Work", owner: "win", review: "jow", steps })
    const on = post("win", { op: "task.hold", task: TASK, on: TASK, hold: "hold-one1", place: PLACE })
    post("win", { op: "task.update", task: TASK, state: "review", at: FIRST, on })
    expect(screen().onScreen).toEqual({ seen: TASK, round: 1, at: FIRST })
    post("jow", { op: "task.update", task: TASK, state: "done", verdict: "approved", ...screen().onScreen })
    show()
    expect(task()?.state).toBe("landing")
  }
  const step = () => {
    const id = screen().steps?.find((s) => s.state === "current")?.id
    if (!id) throw new Error("no current step")
    return id
  }

  test("ending the step late is refused, and works after a fresh look", async () => {
    landing()
    const old = screen().onScreen
    const id = step()
    moves()
    expect(makeActions().endStep("c1", TASK, id, old)).toBe(false)
    sentAgain()
    post("jow", { op: "task.update", task: TASK, state: "done", verdict: "approved", ...screen().onScreen })
    show()
    expect(makeActions().endStep("c1", TASK, step(), screen().onScreen)).toBe(true)
    await settle()
    expect(task()?.state).toBe("done")
  })

  test("a press on a step that opened a moment ago is refused, and says which step is open", async () => {
    landing([
      { words: "deploy", by: "jow" },
      { words: "publish", by: "jow" },
    ])
    const old = screen().onScreen
    post("jow", { op: "task.landed", task: TASK, step: step(), seen: old?.seen })
    show()
    expect(screen().onScreen).toEqual({ seen: old?.seen ?? 0, step: step() })
    expect(makeActions().endStep("c1", TASK, step(), old)).toBe(false)
    expect(makeActions().closeTask("c1", TASK, "moved elsewhere", old)).toBe(false)
    expect(said.map((s) => s.text)).toEqual(["Step not marked done", "Not closed"].map((what) => `${what}: nothing was sent. T2 is now at the step “publish”. Check it and press again.`))
    expect(task()?.state).toBe("landing")
    expect(makeActions().endStep("c1", TASK, step(), screen().onScreen)).toBe(true)
    await settle()
    expect(task()?.state).toBe("done")
  })

  const onLanding: [string, (on: Task["onScreen"]) => boolean][] = [
    ["cancel", (on) => makeActions().cancelTask("c1", TASK, "stop", on)],
    ["close", (on) => makeActions().closeTask("c1", TASK, "stop", on)],
    ["delete", (on) => makeActions().deleteTask("c1", TASK, on)],
    ["done", (on) => makeActions().finishTask("c1", TASK, on)],
    ["end the step", (on) => makeActions().endStep("c1", TASK, step(), on)],
  ]
  for (const [name, press] of onLanding)
    test(`${name}: a step that ends after the press and before the send sends nothing at all`, async () => {
      landing([
        { words: "deploy", by: "jow" },
        { words: "publish", by: "jow" },
      ])
      const on = screen().onScreen
      expect(press(on)).toBe(true)
      post("jow", { op: "task.landed", task: TASK, step: step(), seen: on?.seen })
      show()
      const length = log.length
      await settle()
      expect(log).toHaveLength(length)
      expect(task()?.state).toBe("landing")
      expect(said).toHaveLength(1)
    })

  test("closing sends the step that was on the screen", async () => {
    landing()
    expect(makeActions().closeTask("c1", TASK, "moved elsewhere", screen().onScreen)).toBe(true)
    await settle()
    expect(log.at(-1)?.ev).toEqual({ op: "task.update", task: TASK, state: "done", close: "moved elsewhere", seen: screen().onScreen?.seen, step: "s1" })
  })

  test("closing late is refused, and works after a fresh look", async () => {
    landing()
    const old = screen().onScreen
    moves()
    expect(makeActions().closeTask("c1", TASK, "moved elsewhere", old)).toBe(false)
    expect(makeActions().closeTask("c1", TASK, "moved elsewhere", screen().onScreen)).toBe(true)
    await settle()
    expect(task()?.state).toBe("done")
  })
})
