import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"

import type { SendOptions } from "@kiwi/core/client.ts"
import type { Message as Wire } from "@kiwi/core/protocol.ts"
import { fold, type FoldBase, type Roster } from "@kiwi/core/state.ts"
import { t } from "~/i18n/i18n"
import { onAnnounce } from "~/kit/toasts"
import { makeActions } from "~/live/actions"
import { openedRun, publish, type Run } from "~/live/store"
import { answerAt, opensTo, placeOf, staysIn, whereIs } from "~/live/where-is"
import type { Channel } from "~/model"

const roster: Roster = [
  { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human", sponsor: { user: "u-jow", name: "Jow" } },
  { name: "lead", pk: "pk-lead", owner: false, at: 0, active: true, kind: "agent", sponsor: { user: "u-jow", name: "Jow" } },
  { name: "wren", pk: "pk-wren", owner: false, at: 0, active: true, kind: "agent", sponsor: { user: "u-jow", name: "Jow" } },
]

const wire = (seq: number, from: string, more: Partial<Wire>): Wire => ({ v: 1, id: `m${seq}`, seq, from, pk: `pk-${from}`, sigOk: true, ts: seq * 1000, kind: "msg", body: "", ...more }) as Wire

const base = [wire(1, "jow", { kind: "event", ev: { op: "room.create", id: "design", name: "design" } }), wire(2, "jow", { kind: "event", ev: { op: "task.add", title: "a task" } })]
const question = { kind: "blocking", body: "Ship it?", to: ["jow"], esc: true, choices: ["A: yes", "B: no"] } as const
const step = { kind: "blocking", body: "Sign in", to: ["jow"], esc: true, step: { why: "Only you can", needsPerson: "jow" } } as const
const actions = makeActions()

let sent: { body: string; opts: SendOptions }[]
let said: string[]
let stop: () => void
let relay: Promise<void>
let took: (() => Promise<number>) | null

function open(kept: readonly Wire[], back: readonly Wire[] = [], stored: readonly Wire[] = [], first: readonly Wire[] = base) {
  const folded = fold([...first, ...kept], roster, 0)
  const state = { ...folded, openAsks: [...folded.openAsks, ...back.filter((m) => m.kind === "blocking")] }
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
      if (took) return took()
      throw new Error("sent")
    },
    ch: {
      pk: "pk-jow",
      olderRows: async (before: number, limit: number) => {
        await relay
        return { rows: stored.filter((m) => m.seq < before).slice(-limit), done: true }
      },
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
  relay = Promise.resolve()
  took = null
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

describe("a second click while the first is on its way sends nothing more", () => {
  const above = [wire(9, "jow", { room: "design" })]
  const permission = { tool: "Bash", summary: "ls", nonce: "n", expiresAt: 1, canAllow: true } as unknown as Wire["permission"]

  test.each([
    ["an overrule", question, () => actions.overrule("c", "10", "no")],
    ["an answer", question, () => actions.answerQuestion("c", "10", "A: yes")],
  ] as const)("%s, while the message above is still being read, and it can be tried again after an error", async (_, ask, click) => {
    let read = () => {}
    relay = new Promise((ok) => void (read = ok))
    open([wire(20, "jow", {})], [wire(10, "lead", { ...ask, re: [9] })], above)
    click()
    click()
    await new Promise((r) => setTimeout(r, 10))
    expect(sent).toEqual([])
    read()
    await over()
    expect(sent).toHaveLength(1)
    click()
    await new Promise((r) => setTimeout(r, 10))
    expect(sent).toHaveLength(2)
  })

  test("an overrule of a question you answered goes out, and a permission is answered once", async () => {
    took = () => new Promise<number>(() => {})
    open([wire(20, "lead", { ...question, sig: "s", permission }), wire(21, "jow", { body: "A: yes", re: [20], to: ["lead"] })])
    actions.overrule("c", "20", "B: no")
    actions.overrule("c", "20", "B: no")
    await new Promise((r) => setTimeout(r, 10))
    expect(sent.map((s) => s.body)).toEqual(["B: no"])
    open([wire(30, "lead", { ...question, sig: "s", permission })])
    actions.answerPermission("c", "30", true)
    actions.answerPermission("c", "30", true)
    await new Promise((r) => setTimeout(r, 10))
    expect(sent).toHaveLength(2)
    expect(sent[1]?.opts).toMatchObject({ perm: { ask: "m30", allow: true } })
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

test("an edit is refused when the message was kept in another place than its own, and a delete goes out", async () => {
  open([wire(20, "jow", {}), wire(21, "jow", { re: [9] })], [wire(9, "lead", { dm: true, to: ["jow"] })], [], [])
  actions.editMessage("c", 21, "other words")
  await over()
  expect(sent).toEqual([])
  expect(said[0]).toContain(t("live.rare.place.unknown"))
  said = []
  actions.deleteMessage("c", 21)
  await over()
  expect(sent.map((s) => s.opts.ev)).toEqual([{ op: "msg.delete", seq: 21 }])
})

describe("the place of a spec's request that isn't loaded", () => {
  test("is read from the relay", async () => {
    open([wire(20, "jow", {})], [], [wire(9, "jow", { room: "design" })])
    expect(await placeOf(openedRun("c")!, 9)).toEqual({ kind: "room", room: "design" })
  })

  test("is unknown when it can't be read, and the app says so", async () => {
    open([wire(20, "jow", {})])
    expect(await actions.answersIn("c", { kind: "room", room: "general" }, 9)).toBe(false)
    expect(said[0]).toContain(t("live.rare.place.unknown"))
  })
})

describe("a message is answered where it really is, kept or not", () => {
  const theirs = { dm: true, to: ["wren"], esc: undefined } as const

  test.each([
    ["recent", [wire(20, "lead", { ...question, ...theirs })], []],
    ["older than the places the app keeps", [wire(30, "jow", {})], [wire(20, "lead", { ...question, ...theirs })]],
  ])("a %s message between two others takes no answer and has no place for a comment", async (_, kept, back) => {
    open(kept, back)
    actions.answerQuestion("c", "20", "A: yes")
    await over()
    expect(sent).toEqual([])
    expect(said[0]).toContain(t("live.channel.theirs"))
    await expect(placeOf(openedRun("c")!, 20)).rejects.toThrow(t("live.channel.theirs"))
  })

  test("a recent direct question is answered to its sender only", async () => {
    open([wire(20, "lead", { ...question, dm: true })])
    actions.answerQuestion("c", "20", "A: yes")
    await over()
    expect(sent.map(routeOf)).toEqual([{ dm: true, to: ["lead"], re: [20] }])
  })

  test("a second message an answer also settles is named only when it is in the same place", async () => {
    open([wire(20, "lead", {}), wire(21, "wren", { dm: true, to: ["lead"] }), wire(22, "lead", {})])
    const run = openedRun("c")!
    expect((await answerAt(run, run.messages[2]!, [22, 21, 20, 900])).re).toEqual([22, 20])
  })

  test("an event without a room never decides where an answer goes: the first known room does", async () => {
    const { answerAt } = await import("~/live/where-is")
    const event = wire(20, "lead", { kind: "event", ev: { op: "task.wait", task: 2, reason: "an answer" } })
    const design = wire(21, "lead", { room: "design" })
    const general = wire(22, "lead", {})
    open([event, design, general])
    const run = openedRun("c")!
    expect(await answerAt(run, event, [21, 22])).toEqual({ room: "design", re: [20, 21] })
    expect(await answerAt(run, design, [20, 22])).toEqual({ room: "design", re: [21, 20] })
    expect(await answerAt(run, event)).toEqual({ re: [20] })
  })

  test("a loaded message whose place is gone is looked up, and a reply from another place is refused", async () => {
    open([wire(30, "jow", {})], [wire(20, "lead", { dm: true, to: ["jow"] }), wire(21, "lead", { room: "design" })])
    const run = openedRun("c")!
    expect(await placeOf(run, 20)).toEqual({ kind: "dm", with: "lead" })
    await staysIn(run, 20, { kind: "dm", with: "lead" })
    await staysIn(run, 21, { kind: "room", room: "design" })
    for (const seq of [20, 21]) await expect(staysIn(run, seq, { kind: "room", room: "general" })).rejects.toThrow(t("live.rare.place.unknown"))
  })
})

test("a message in a spec's room can be answered from the main chat and from that room, and from no other", async () => {
  const specs = [
    wire(3, "jow", { body: "a list, please" }),
    wire(4, "lead", { kind: "event", ev: { op: "spec.set", ask: 3, text: "# A list\n\n## Done when\n- [ ] it is there" } }),
    wire(5, "jow", { kind: "event", ev: { op: "spec.approve", ask: 3, v: 4 } }),
    wire(20, "lead", { re: [3] }),
  ]
  open(specs)
  expect(await placeOf(openedRun("c")!, 20)).toEqual({ kind: "room", room: "spec:3" })
  expect(await actions.answersIn("c", { kind: "room", room: "general" }, 20)).toBe(true)
  expect(await actions.answersIn("c", { kind: "room", room: "spec:3" }, 20)).toBe(true)
  expect(await actions.answersIn("c", { kind: "room", room: "design" }, 20)).toBe(false)
})

test("a message in one spec's room can't be answered from another spec's room", async () => {
  const spec = (ask: number, name: string) => [
    wire(ask, "jow", { body: name }),
    wire(ask + 1, "lead", { kind: "event", ev: { op: "spec.set", ask, text: `# ${name}\n\n## Done when\n- [ ] it is there` } }),
    wire(ask + 2, "jow", { kind: "event", ev: { op: "spec.approve", ask, v: ask + 1 } }),
  ]
  const event = wire(21, "lead", { kind: "event", ev: { op: "task.wait", task: 2, reason: "an answer" } })
  open([...spec(3, "A list"), ...spec(6, "A map"), wire(20, "lead", { re: [3] }), event])
  const general = { kind: "room", room: "general" } as const
  expect(await actions.answersIn("c", general, 20)).toBe(true)
  expect(await actions.answersIn("c", { kind: "room", room: "spec:6" }, 20)).toBe(false)
  expect(await actions.answersIn("c", general, 21)).toBe(true)
  expect(await actions.answersIn("c", { kind: "room", room: "spec:6" }, 21)).toBe(false)
  const run = openedRun("c")!
  expect(await answerAt(run, event, [20])).toEqual({ re: [21] })
})

test("an answer to an old message lands where the app says, read from the saved places", async () => {
  const first = [
    ...base,
    wire(3, "jow", { body: "a list, please" }),
    wire(4, "lead", { kind: "event", ev: { op: "spec.set", ask: 3, text: "# A list\n\n## Done when\n- [ ] it is there" } }),
    wire(5, "jow", { kind: "event", ev: { op: "spec.approve", ask: 3, v: 4 } }),
    wire(6, "lead", { re: [3] }),
    wire(7, "lead", { room: "design" }),
    wire(8, "wren", { re: [7] }),
    wire(9, "wren", { task: 2 }),
    wire(10, "lead", { dm: true, to: ["jow"] }),
    wire(11, "wren", { body: "for all" }),
    ...Array.from({ length: 5_100 }, (_, i) => wire(20 + i, "lead", {})),
  ]
  const kept: { base?: FoldBase } = {}
  fold(first, roster, 0, null, null, null, (b) => void (kept.base = b))
  const after = (more: readonly Wire[]) => fold([wire(6_000, "lead", {}), ...more], roster, 0, null, null, kept.base)
  open([], [], first, [])
  const run: Run = { ...openedRun("c")!, state: after([]), savedPlaces: kept.base!.olderPlaces, messages: [] }
  expect(run.state.placeOf.has(11)).toBe(false)
  const wheres = new Map([
    [3, { kind: "room", room: "spec:3" }],
    [6, { kind: "room", room: "spec:3" }],
    [7, { kind: "room", room: "design" }],
    [8, { kind: "room", room: "design" }],
    [9, { kind: "task", task: 2 }],
    [10, { kind: "dm", with: "lead" }],
    [11, { kind: "room", room: "general" }],
  ] as const)
  for (const [seq, where] of wheres) {
    const at = await whereIs(run, seq)
    await staysIn(run, seq, where)
    const answer = wire(
      6_001,
      "jow",
      (await answerAt(
        run,
        first.find((m) => m.seq === seq)!
      )) as Partial<Wire>
    )
    const { placeOf: places, roomOf: rooms, rejected } = after([answer])
    expect([seq, rejected.get(6_001), places.get(6_001), rooms.get(6_001) ?? "general"]).toEqual([seq, undefined, at.place, at.room ?? "general"])
  }
}, 60_000)

test("nothing goes to a members-only room you aren't in, as an answer or a new line, and the app names the room", async () => {
  const inside = wire(20, "lead", { room: "r1" })
  open([
    wire(19, "jow", {
      kind: "event",
      ev: {
        op: "room.create",
        id: "r1",
        name: "quiet-corner",
        members: [
          { name: "jow", pk: "pk-jow" },
          { name: "lead", pk: "pk-lead" },
        ],
      },
    }),
    inside,
  ])
  const run = { ...openedRun("c")!, me: "wren" }
  expect(run.state.rooms.get("r1")?.members).toHaveLength(2)
  const words = t("live.rare.members.only", { room: "quiet-corner" })
  await expect(answerAt(run, inside)).rejects.toThrow(words)
  await expect(staysIn(run, 20, { kind: "room", room: "r1" })).rejects.toThrow(words)
  expect(() => opensTo(run, { room: "r1" })).toThrow(words)
  expect(() => opensTo(run, { room: "design" })).not.toThrow()
  expect(() => opensTo(run, { room: "gone" })).toThrow(t("live.rare.place.unknown"))
  expect(() => opensTo({ ...run, me: "jow" }, { room: "r1" })).not.toThrow()
})

test("the old request of a spec is answered in the spec's room once its place is gone", async () => {
  const specs = [
    wire(3, "jow", { body: "a list, please" }),
    wire(4, "lead", { kind: "event", ev: { op: "spec.set", ask: 3, text: "# A list\n\n## Done when\n- [ ] it is there" } }),
    wire(5, "jow", { kind: "event", ev: { op: "spec.approve", ask: 3, v: 4 } }),
  ]
  open(specs)
  const run = { ...openedRun("c")!, me: "wren" }
  expect(await answerAt(run, specs[0]!)).toEqual({ re: [3] })
  const gone = { ...run, state: { ...run.state, placeOf: new Map(), roomOf: new Map(), threadOf: new Map() } }
  expect(await answerAt(gone, specs[0]!)).toEqual({ re: [3] })
  await staysIn(gone, 3, { kind: "room", room: "general" })
  await staysIn(gone, 3, { kind: "room", room: "spec:3" })
})

test("a comment the spec no longer lists takes no answer once its place is gone", async () => {
  const comment = wire(6, "lead", { re: [3] })
  const under = wire(7, "lead", { re: [6] })
  const more = Array.from({ length: 100 }, (_, i) => wire(10 + i, "lead", { re: [3] }))
  open([
    wire(3, "jow", { body: "a list, please" }),
    wire(4, "lead", { kind: "event", ev: { op: "spec.set", ask: 3, text: "# A list\n\n## Done when\n- [ ] it is there" } }),
    wire(5, "jow", { kind: "event", ev: { op: "spec.approve", ask: 3, v: 4 } }),
    comment,
    under,
    ...more,
  ])
  const run = openedRun("c")!
  expect(await answerAt(run, comment)).toEqual({ re: [6] })
  const gone = { ...run, state: { ...run.state, placeOf: new Map(), roomOf: new Map(), threadOf: new Map() } }
  const words = t("live.rare.place.unknown")
  for (const m of [comment, under]) {
    await expect(answerAt(gone, m)).rejects.toThrow(words)
    await expect(staysIn(gone, m.seq, { kind: "room", room: "general" })).rejects.toThrow(words)
  }
})
