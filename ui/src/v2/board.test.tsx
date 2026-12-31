import "~/i18n/en/v2"

import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { Event, Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, handedOver, type ChannelState, type FoldBase, type Roster } from "@kiwi/core/state.ts"
import { asksOf, groupsOf, tasksOf } from "~/live/map"
import { startsLate } from "~/live/reach"
import { specAsksOf, specsOf } from "~/live/specs"
import type { Channel } from "~/model"
import { ActContext, AppContext, NavContext, type Act, type Ctx, type Nav } from "~/nav"
import { boardDecisions, boardNeeds, boardTasks } from "~/v2/board"
import { SpecsPage } from "~/v2/specs-page"
import { wordsRaw, wrote } from "~/words"

const DAY = 86_400_000
const START = 1_800_000_000_000
const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", display: "Jow" },
  { name: "atlas", pk: "pk-atlas", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
  { name: "win", pk: "pk-win", owner: false, at: 0, active: true, kind: "agent", runs: { harness: "claude" } },
]

const wire = (seq: number, from: string, more: Partial<Wire>): Wire => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: START + seq, kind: "msg", body: "", ...more }) as Wire
const ev = (seq: number, from: string, op: Event): Wire => wire(seq, from, { kind: "event", ev: op })

function channelOf(wires: Wire[], me = "jow", now = START + 1000): Channel {
  const state = fold(wires, roster, now)
  const specs = specsOf(state, me)
  const { asks, held, settled } = asksOf(state, wires, me, me === "jow", [], roster, new Map(), now)
  return {
    code: "kiwi",
    title: "kiwi",
    youOwn: me === "jow",
    you: me,
    repos: [],
    rooms: [],
    directs: [],
    theirs: [],
    people: [],
    nicknames: new Map([["jow", "Jow"]]),
    messages: [],
    tasks: tasksOf(state, held, me, wires, now),
    taskGroups: groupsOf(state, me, now),
    asks: [...asks, ...specAsksOf(specs)],
    settled,
    specs,
    free: [],
    connection: "live",
  } as unknown as Channel
}

const page = (channel: Channel): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={{ app: { channel, actions: {} }, go: () => {} } as unknown as Ctx}>
      <NavContext.Provider value={{ tab: "specs", part: "spec" } as unknown as Nav}>
        <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>
          <SpecsPage channel={channel} />
        </ActContext.Provider>
      </NavContext.Provider>
    </AppContext.Provider>
  )

const ask = wire(1, "win", { kind: "blocking", body: "Ship on Friday?\n\nThe fix is still in review.", to: ["jow"], esc: true, choices: ["Yes", "Wait"] })
const answer = wire(2, "jow", { body: "Wait for the fix", re: [1], to: ["win"] })
const handed = wire(3, "win", { kind: "blocking", body: handedOver("win", "Dim or hide?", {}), to: ["atlas"] })
const settle = wire(4, "atlas", { body: "Dim", re: [3], to: ["win"] })

describe("what was decided", () => {
  test("an answered question shows the answer, the question with its context, who answered, and opens the question", () => {
    expect(boardDecisions(channelOf([ask, answer]))).toEqual([
      { id: "1", at: START + 2, by: "Jow", question: "Ship on Friday?", why: "The fix is still in review.", answer: "Wait for the fix", opens: { to: "message", seq: 1 } },
    ])
  })

  test("answers from a month ago are still there, the lead's own too", () => {
    const got = boardDecisions(channelOf([ask, answer, handed, settle], "jow", START + 30 * DAY))
    expect(got.map((d) => d.answer)).toEqual(["Dim", "Wait for the fix"])
  })

  test("your overrule replaces the lead's answer and names what it replaced", () => {
    const over = wire(5, "jow", { body: "Hide them", re: [4], to: ["atlas"] })
    expect(boardDecisions(channelOf([handed, settle, over]))).toMatchObject([{ id: "4", by: "Jow", answer: "Hide them", before: "instead of atlas's “Dim”" }])
  })

  test("a deleted answer leaves the page", () => {
    expect(boardDecisions(channelOf([ask, answer, ev(3, "jow", { op: "msg.delete", seq: 2 })]))).toEqual([])
  })
})

describe("older decisions the app hasn't loaded", () => {
  const NOTE = "Older decisions may exist"

  test("the page says so when the loaded messages start after the first one, also with none to show", () => {
    expect(startsLate([wire(40, "win", {})], [wire(90, "win", {})])).toBe(true)
    expect(page({ ...channelOf([ask, answer]), partial: true })).toContain(NOTE)
    expect(page({ ...channelOf([]), partial: true })).toContain(NOTE)
  })

  test("and says nothing when the app has it all", () => {
    expect(startsLate([], [wire(1, "win", {})])).toBe(false)
    expect(startsLate([wire(1, "win", {})], [wire(90, "win", {})])).toBe(false)
    expect(startsLate([], [])).toBe(false)
    expect(page(channelOf([ask, answer]))).not.toContain(NOTE)
  })
})

describe("an approval stays with the words that were approved", () => {
  const LOCAL = "# Export\n\nKeep local.\n\n## Done when\n- [ ] it exports"
  const SENT = "# Upload\n\nSend externally.\n\n## Done when\n- [ ] it uploads"
  const approved = [
    wire(1, "jow", { body: "Please add an export" }),
    ev(2, "atlas", { op: "spec.set", ask: 1, text: LOCAL }),
    ev(3, "atlas", { op: "spec.ready", ask: 1, v: 2 }),
    ev(4, "jow", { op: "spec.approve", ask: 1, v: 2 }),
  ]
  const edited = [...approved, ev(5, "win", { op: "spec.set", ask: 1, text: SENT }), ev(6, "win", { op: "spec.ready", ask: 1, v: 5 })]

  test("an edit nobody approved doesn't show under the approver, until they approve it", () => {
    const channel = channelOf(edited)
    expect(channel.specs?.[0]?.changed).toBe(true)
    expect(boardDecisions(channel)).toMatchObject([{ by: "Jow", at: START + 4, answer: "Approved: Export", question: "Keep local." }])
    const again = channelOf([...edited, ev(7, "jow", { op: "spec.approve", ask: 1, v: 5 })])
    expect(boardDecisions(again)).toMatchObject([{ by: "Jow", at: START + 7, answer: "Approved: Upload", question: "Send externally." }])
  })

  test("a verdict shows the spec it was given on, and its note", () => {
    const dropped = channelOf([...edited, ev(7, "jow", { op: "spec.result", ask: 1, verdict: "dropped", note: "Not now" })])
    expect(boardDecisions(dropped)).toMatchObject([{ by: "Jow", at: START + 7, answer: "Cancelled: Upload", question: "Not now" }])
  })
})

describe("text from a members-only room stays with its members", () => {
  const SECRET = "The buyer is Example Corp"
  const ID = "r-private"
  const members = ["jow", "atlas", "win"].map((name) => ({ name, pk: `pk-${name}` }))
  const seal = (seq: number, n: number, more: Partial<Wire>): Wire => ({ ...ev(seq, "jow", { op: "room.seal", id: ID, n, keys: [], meta: { iv: "", ct: "" } }), ...more })
  const opened = seal(1, 1, { opened: { name: "private", members } })
  const inside = { room: ID, sealed: { room: ID, n: 1 } }
  const question = wire(2, "win", { kind: "blocking", body: `Tell the team? ${SECRET}`, to: ["atlas"], holds: [8], ...inside })
  const work = ev(8, "win", { op: "task.add", title: "Announce it" })
  const reply = wire(3, "atlas", { body: `Not yet. ${SECRET}`, re: [2], to: ["win"], ...inside })
  const followUp = wire(4, "atlas", { kind: "ask", body: `Then when? ${SECRET}`, to: ["win"], ...inside })
  const followReply = wire(5, "win", { body: `Monday. ${SECRET}`, re: [4], to: ["atlas"], ...inside })
  const answered = [opened, question, reply, followUp, followReply]
  const removed = seal(9, 2, { proven: true })

  const shows = (wires: Wire[], me: string) => {
    const channel = channelOf(wires, me)
    return page(channel) + JSON.stringify([boardNeeds(channel), boardDecisions(channel)])
  }

  test("a member sees the open question and the answered one", () => {
    expect(shows([opened, question, work], "atlas")).toContain(SECRET)
    expect(shows(answered, "atlas")).toContain(SECRET)
  })

  test("once out of the room they see neither, though their app had read both", () => {
    expect(shows([opened, question, work, removed], "atlas")).not.toContain(SECRET)
    expect(shows([...answered, removed], "atlas")).not.toContain(SECRET)
    expect(shows([...answered, removed], "win")).not.toContain(SECRET)
  })

  test("a request made in the room keeps its words for those in it, and only its number for who left", () => {
    const log = [
      opened,
      wire(2, "jow", { body: SECRET, ...inside }),
      ev(3, "win", { op: "spec.set", ask: 2, text: "# Announcement\n\n- [ ] it is announced" }),
      { ...ev(4, "win", { op: "task.add", title: "Write it" }), re: [2] },
      wire(5, "win", { kind: "blocking", body: "Announce it now?", to: ["atlas"], holds: [2] }),
    ]
    const quotes = (wires: Wire[], me = "atlas") => {
      const channel = channelOf(wires, me)
      return {
        spec: channel.specs?.map((s) => s.words),
        groups: channel.taskGroups.flatMap((g) => (g.head.kind === "ask" ? [g.head.words] : [])),
        held: channel.asks.flatMap((a) => (a.kind === "question" ? (a.heads ?? []).map((h) => h.words) : [])),
      }
    }
    expect(quotes(log)).toEqual({ spec: [wrote(SECRET)], groups: [SECRET], held: [SECRET] })
    expect(quotes([...log, removed])).toEqual({ spec: [null], groups: [null], held: [null] })
    const left = ev(9, "atlas", { op: "room.leave", id: ID })
    expect(quotes([...log, left])).toEqual({ spec: [null], groups: [null], held: [null] })
    expect(quotes([...log, left], "jow")).toEqual({ spec: [wrote(SECRET)], groups: [SECRET], held: [] })
    expect(shows([...log, left], "atlas")).not.toContain(SECRET)
    expect(shows([...log, removed], "atlas")).not.toContain(SECRET)
  })

  test("a spec with no heading, on a request made in the room, shows by its number wherever it is on the page", () => {
    const request = wire(2, "jow", { body: SECRET, ...inside })
    const draft = [opened, request, ev(3, "win", { op: "spec.set", ask: 2, text: "- [ ] it is announced" }), ev(4, "win", { op: "spec.ready", ask: 2, v: 3 })]
    const approved = [...draft, ev(5, "jow", { op: "spec.approve", ask: 2, v: 3 })]
    const dropped = [...approved, ev(6, "jow", { op: "spec.result", ask: 2, verdict: "dropped" })]
    expect(channelOf([...approved, removed], "atlas").specs).toHaveLength(1)
    expect(shows([...draft, removed], "atlas")).not.toContain(SECRET)
    expect(shows([...approved, removed], "atlas")).not.toContain(SECRET)
    expect(shows([...dropped, removed], "atlas")).not.toContain(SECRET)
    expect(boardDecisions(channelOf([...approved, removed], "atlas"))).toMatchObject([{ answer: "Approved: #2" }])
    expect(boardDecisions(channelOf([...dropped, removed], "atlas"))).toMatchObject([{ answer: "Cancelled: #2" }])
  })

  test("the Specs list and the spec's page call it by its number too, also once the log is trimmed", () => {
    const FAR = 9_000
    const request = wire(2, "jow", { body: SECRET, ...inside })
    const draft = [opened, request, ev(3, "win", { op: "spec.set", ask: 2, text: "- [ ] it is announced" })]
    const titles = (state: ChannelState) => specsOf(state, "atlas").map((s) => wordsRaw(s.title))
    expect(titles(fold([...draft, removed], roster, START + 1000))).toEqual(["#2"])

    const kept: { base?: FoldBase } = {}
    fold([...draft, wire(FAR, "win", { body: "hello" })], roster, START + FAR, null, null, null, (b) => void (kept.base = b))
    expect(kept.base?.roomOf.map(([seq]) => seq)).not.toContain(2)
    expect(titles(fold([seal(FAR + 1, 2, { proven: true })], roster, START + FAR + 10, null, null, kept.base ?? null))).toEqual(["#2"])
  })

  test("the copies the app keeps of older messages carry only the room, and stay hidden too", () => {
    const lean = answered.map((m) => (m.sealed ? { ...m, sealed: undefined } : m))
    expect(shows([...lean, removed], "atlas")).not.toContain(SECRET)
  })
})

describe("the page is right when the lead stops halfway", () => {
  const SPEC = "# Export\n\n## Why\nPeople copy the board by hand.\n\n## Done when\n- [ ] it exports"
  const planned = [
    wire(1, "jow", { body: "Please add an export" }),
    ev(2, "atlas", { op: "spec.set", ask: 1, text: SPEC }),
    ev(3, "atlas", { op: "spec.ready", ask: 1, v: 2 }),
    ev(4, "jow", { op: "spec.approve", ask: 1, v: 2 }),
    ev(5, "win", { op: "task.add", title: "Fix the flaky test" }),
    ev(6, "win", { op: "task.claim", task: 5 }),
    wire(7, "win", { kind: "blocking", body: "Skip it on Windows?", to: ["jow"], esc: true, holds: [5] }),
  ]

  test("with no word from the lead after it planned, every row still comes from the board", () => {
    const channel = channelOf(planned)
    expect(boardTasks(channel).map((task) => [task.id, task.owner])).toEqual([[5, "win"]])
    expect(boardNeeds(channel).map((need) => need.id)).toEqual(["7"])
    expect(boardDecisions(channel)).toMatchObject([{ id: "spec-1", by: "Jow", answer: "Approved: Export", question: "People copy the board by hand.", opens: { to: "spec", ask: 1 } }])
  })

  test("what happens after it stopped shows without it", () => {
    const channel = channelOf([...planned, wire(8, "jow", { body: "Yes, skip it", re: [7], to: ["win"] }), ev(9, "win", { op: "task.update", task: 5, state: "done" })])
    expect(boardTasks(channel)).toEqual([])
    expect(boardNeeds(channel)).toEqual([])
    expect(boardDecisions(channel).map((d) => d.answer)).toEqual(["Yes, skip it", "Approved: Export"])
    expect(page(channel)).toContain("Yes, skip it")
  })

  test("a spec that closes by itself is done, and the decision stays who approved it", () => {
    const done = SPEC.replace("- [ ]", "- [x]")
    const closed = [
      ...planned,
      { ...ev(8, "atlas", { op: "task.add", title: "Build it" }), re: [1] },
      ev(9, "atlas", { op: "spec.set", ask: 1, text: done }),
      ev(10, "atlas", { op: "task.update", task: 8, state: "done" }),
    ]
    const channel = channelOf(closed)
    expect(channel.specs?.[0]?.result).toMatchObject({ verdict: "accepted", auto: true })
    expect(boardDecisions(channel)).toMatchObject([{ by: "Jow", answer: "Approved: Export" }])
  })
})
