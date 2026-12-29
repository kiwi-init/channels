import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { homeOf } from "~/home"
import type { Channel, ChannelTile, HomeChannel, Message, Person, Room, Spec, Task } from "~/model"
import {
  answerKey,
  gripKey,
  hasChat,
  mainChatKeeps,
  menuAt,
  projectCards,
  roomNews,
  roomsWithNews,
  sideLabel,
  specGroupsOf,
  specHarnesses,
  stateOf,
  threadsOf,
  wantsLead,
  windowTitle,
} from "~/v2/parts"

const task = (id: number, more: Partial<Task> = {}): Task => ({
  id,
  title: `Task ${id}`,
  status: "doing",
  createdBy: "jow",
  createdAt: 0,
  updatedAt: id,
  notes: [],
  rounds: [],
  history: [],
  archived: false,
  ...more,
})

const tile = (code: string, more: Partial<ChannelTile> = {}): ChannelTile => ({ code, title: code, state: "member", unread: 0, needsYou: 0, last: 0, ...more })

describe("a project's threads are its live tasks, the ones that need someone first", () => {
  test("needs you, then working, then in review, then landing, then to do; newest first within each", () => {
    const tasks = [task(1, { status: "todo" }), task(2, { status: "review" }), task(3), task(4, { status: "waiting" }), task(5), task(6, { status: "landing" })]
    expect(threadsOf({ tasks }).open.map((t) => t.id)).toEqual([4, 5, 3, 2, 6, 1])
  })

  test("done threads are kept apart, newest first, and archived or cancelled ones are left out", () => {
    const tasks = [task(1, { status: "done" }), task(2, { status: "done" }), task(3, { status: "done", archived: true }), task(4, { cancelled: true }), task(5)]
    const threads = threadsOf({ tasks })
    expect(threads.open.map((t) => t.id)).toEqual([5])
    expect(threads.done.map((t) => t.id)).toEqual([2, 1])
  })

  test("a thread's state is one of five words a person reads", () => {
    expect(["waiting", "doing", "review", "landing", "todo", "done"].map((status) => stateOf({ status: status as Task["status"] }))).toEqual(["needs", "working", "review", "review", "todo", "done"])
  })
})

describe("the projects home", () => {
  test("lists the projects you're in, the ones that need you first, then the latest", () => {
    const home: HomeChannel[] = [{ code: "b", title: "b", lead: "atlas", leadName: "Atlas", asks: [], doneToday: 0, red: 0, agents: [] }]
    const cards = projectCards([tile("a", { last: 5 }), tile("b", { needsYou: 2, last: 1 }), tile("c", { last: 9 }), tile("d", { state: "waiting", last: 99 })], home, null)
    expect(cards.map((c) => c.code)).toEqual(["b", "c", "a"])
    expect(cards[0]?.coordinator).toBe("Atlas")
    expect(cards[1]?.coordinator).toBeNull()
  })

  test("the open channel, which home leaves out, has the card it has while another channel is open", () => {
    const agent = (name: string, more: Partial<Person> = {}): Person => ({ name, kind: "agent", owner: false, you: false, presence: "online", lastSeen: 0, joined: 0, messages: 0, ...more })
    const busy: Partial<Person> = { activity: { state: "working" } }
    const open = (lead: Partial<Person>): Pick<Channel, "code" | "title" | "lead" | "people" | "asks" | "tasks" | "nicknames"> => ({
      code: "a",
      title: "a",
      lead: "atlas",
      people: [agent("atlas", lead), agent("win", busy), agent("gone", { ...busy, left: true }), agent("ridge", { ...busy, presence: "offline" })],
      asks: [],
      tasks: [],
      nicknames: new Map([["atlas", "Atlas"]]),
    })
    const cardOf = (lead: Partial<Person>) => projectCards([tile("a")], [], open(lead))
    expect(cardOf(busy)).toMatchObject([{ coordinator: "Atlas", lead: "working", working: 2 }])
    expect(cardOf({ presence: "offline" })).toMatchObject([{ coordinator: "Atlas", lead: "off", working: 1 }])
    for (const lead of [busy, { presence: "offline" as const }, {}]) expect(cardOf(lead)).toEqual(projectCards([tile("a")], [homeOf(open(lead))], null))
  })
})

describe("the main chat is the user and the coordinator, nobody else", () => {
  const people = [
    { name: "jow", kind: "human" },
    { name: "atlas", kind: "agent" },
    { name: "win", kind: "agent" },
  ] as Person[]

  const general = { kind: "room", room: "general" } as const

  test("what other agents posted before the rule stays, and only what they posted under it is kept out", () => {
    const keeps = mainChatKeeps({ lead: "atlas", people })
    expect([{ from: "jow" }, { from: "atlas" }, { from: "win" }, { from: "win", system: true }].map(keeps)).toEqual([true, true, true, true])
    expect([{ from: "jow" }, { from: "atlas" }, { from: "win" }, { from: "win", system: true }].map((m) => keeps({ ...m, aside: true }))).toEqual([true, true, false, true])
  })

  test("with no coordinator yet, everything shows", () => {
    expect(mainChatKeeps({ people })({ from: "win", aside: true })).toBe(true)
  })

  test("a channel has a chat once somebody writes in the main chat, or when its history starts before what is loaded", () => {
    const said = (more: Partial<Message>) => [{ seq: 1, from: "win", where: general, ...more }] as Message[]
    expect(hasChat({ messages: [] })).toBe(false)
    expect(hasChat({ messages: said({ system: true }) })).toBe(false)
    expect(hasChat({ messages: said({ where: { kind: "dm", with: "win" } }) })).toBe(false)
    expect(hasChat({ messages: said({}) })).toBe(true)
    expect(hasChat({ messages: [], partial: true })).toBe(true)
  })
})

test("the Agents menu offers an orchestrator to the owner alone, and only while there is none", () => {
  const base = { youOwn: true, people: [] as Person[] }
  expect(wantsLead(base)).toBe(true)
  expect(wantsLead({ ...base, youOwn: false })).toBe(false)
  expect(wantsLead({ ...base, starting: 1 })).toBe(false)
  expect(wantsLead({ ...base, rosterPending: true })).toBe(false)
  expect(wantsLead({ ...base, lead: "atlas", people: [{ name: "atlas", kind: "agent" } as Person] })).toBe(false)
})

const spec = (ask: number, more: Partial<Spec> = {}): Spec => ({
  ask,
  title: [{ text: `Spec ${ask}` }] as unknown as Spec["title"],
  words: [] as unknown as Spec["words"],
  by: "maya",
  at: ask,
  text: [] as unknown as Spec["text"],
  v: 1,
  edited: { by: "atlas", at: ask },
  edits: 1,
  editors: ["atlas"],
  stage: "draft",
  backs: [],
  tasks: [],
  ...more,
})

describe("a project's specs, as rooms: what waits on you, what's working, what's next, and the resolved folded away", () => {
  test("a spec ready for your approval or delivered to you waits on you; drafts and planned ones are working; approved ones wait in line", () => {
    const specs = [
      spec(1, { stage: "draft", ready: { by: "atlas", at: 1, v: 1 }, canJudge: true }),
      spec(2, { stage: "draft" }),
      spec(3, { stage: "delivered", canJudge: true }),
      spec(4, { stage: "working", tasks: [9] }),
      spec(5, { stage: "queued", queue: 2 }),
      spec(6, { stage: "queued", queue: 1 }),
      spec(7, { stage: "queued", planner: "win" }),
      spec(8, { stage: "accepted", result: { by: "maya", at: 8, verdict: "accepted" } }),
      spec(9, { stage: "draft", ready: { by: "atlas", at: 9, v: 1 } }),
    ]
    const g = specGroupsOf({ specs })
    expect(g.needs.map((s) => s.ask)).toEqual([3, 1])
    expect(g.working.map((s) => s.ask)).toEqual([9, 7, 4, 2])
    expect(g.next.map((s) => s.ask)).toEqual([6, 5])
    expect(g.resolved.map((s) => s.ask)).toEqual([8])
  })

  test("a spec shows the harnesses of the agents on its tasks and its planner, once each", () => {
    const people = [
      { name: "win", kind: "agent", harness: "claude" },
      { name: "nova", kind: "agent", harness: "codex" },
      { name: "pixel", kind: "agent", harness: "claude" },
      { name: "maya", kind: "human" },
    ] as unknown as Person[]
    const tasks = [task(9, { owner: "win" }), task(10, { owner: "pixel" }), task(11, { owner: "nova", cancelled: true })]
    expect(specHarnesses({ people, tasks }, { tasks: [9, 10, 11], planner: "maya" })).toEqual(["claude"])
    expect(specHarnesses({ people, tasks }, { tasks: [9], planner: "nova" })).toEqual(["claude", "codex"])
  })
})

describe("the window title names where you are, nearest first", () => {
  test("place, then channel, then the app", () => {
    expect(windowTitle(["# releases", "kiwi"], "Channels")).toBe("# releases · kiwi · Channels")
    expect(windowTitle([null, "kiwi"], "Channels")).toBe("kiwi · Channels")
    expect(windowTitle([undefined, undefined], "Channels")).toBe("Channels")
  })
  test("a thread title's code marks and stray spaces drop out", () => {
    expect(windowTitle(["Speed up `kiwi listen` ", "kiwi"], "Channels")).toBe("Speed up kiwi listen · kiwi · Channels")
  })
})

describe("a sidebar row says what its dot and count show", () => {
  const card = { title: "kiwi", needsYou: 0, unread: 0, working: 0, lead: null, coordinator: "atlas" } as const
  test("the title alone when nothing is going on", () => {
    expect(sideLabel(card)).toBe("kiwi")
  })
  test("what needs you wins over unread, and the working count follows", () => {
    expect(sideLabel({ ...card, needsYou: 3, unread: 9, working: 2 })).toBe("kiwi, 3 need you, 2 working")
    expect(sideLabel({ ...card, unread: 4 })).toBe("kiwi, 4 unread")
  })
  test("an offline orchestrator is said by name", () => {
    expect(sideLabel({ ...card, lead: "off" })).toBe("kiwi, atlas is offline")
    expect(sideLabel({ ...card, lead: "off", coordinator: null })).toBe("kiwi")
  })
})

describe("a sidebar row's menu opens where it was asked for", () => {
  const row = { left: 12, right: 252, top: 280, bottom: 304 }
  test("a right-click opens it at the pointer, like every other menu", () => {
    expect(menuAt(row, { x: 140, y: 290 })).toEqual({ x: 140, y: 290 })
  })
  test("the menu key, with no pointer on the row, opens it under the row", () => {
    expect(menuAt(row, { x: 0, y: 0 })).toEqual({ x: 12, y: 308 })
  })
})

describe("the panel's edge answers the keys of a window splitter", () => {
  const column = { min: 120, max: 440, step: 8 }
  test("the arrows widen and narrow it a step at a time, within its limits", () => {
    expect(gripKey("ArrowLeft", 232, column)).toBe(240)
    expect(gripKey("ArrowRight", 232, column)).toBe(224)
    expect(gripKey("ArrowLeft", 436, column)).toBe(440)
    expect(gripKey("ArrowRight", 124, column)).toBe(120)
  })
  test("with a panel open its floor is the panel's narrowest, so the arrows stop there instead of sticking below it", () => {
    const panel = { ...column, min: 360 }
    expect(gripKey("ArrowRight", 360, panel)).toBe(360)
    expect(gripKey("ArrowRight", 368, panel)).toBe(360)
    expect(gripKey("Home", 400, panel)).toBe(360)
    expect(gripKey("ArrowLeft", 360, panel)).toBe(368)
  })
  test("Home and End jump to its narrowest and widest", () => {
    expect(gripKey("Home", 232, column)).toBe(120)
    expect(gripKey("End", 232, column)).toBe(440)
  })
  test("Enter folds it away, like dragging past its narrowest", () => {
    expect(gripKey("Enter", 232, column)).toBe("fold")
  })
  test("other keys pass through", () => {
    expect(gripKey("a", 232, column)).toBeNull()
    expect(gripKey("Tab", 232, column)).toBeNull()
  })
})

describe("answerKey", () => {
  const key = (code: string, mods: Partial<Record<"altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "isComposing", boolean>> = {}) => ({
    code,
    altKey: true,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    isComposing: false,
    ...mods,
  })
  test("Alt and a letter pick that option", () => {
    expect(answerKey(key("KeyA"), 2)).toBe(0)
    expect(answerKey(key("KeyB"), 2)).toBe(1)
  })
  test("reads the physical key, so ⌥A on a Mac still means A", () => {
    expect(answerKey(key("KeyC"), 3)).toBe(2)
  })
  test("a letter past the last option, or a non-letter, does nothing", () => {
    expect(answerKey(key("KeyC"), 2)).toBeNull()
    expect(answerKey(key("Digit1"), 2)).toBeNull()
  })
  test("only Alt alone counts", () => {
    expect(answerKey(key("KeyA", { altKey: false }), 2)).toBeNull()
    expect(answerKey(key("KeyA", { metaKey: true }), 2)).toBeNull()
    expect(answerKey(key("KeyA", { ctrlKey: true }), 2)).toBeNull()
    expect(answerKey(key("KeyA", { shiftKey: true }), 2)).toBeNull()
    expect(answerKey(key("KeyA", { isComposing: true }), 2)).toBeNull()
  })
})

describe("an old room shows only while it has news", () => {
  test("rooms with something unread are listed, a muted one only for a mention, and never the main chat", () => {
    const room = (id: string, more: Partial<Room> = {}): Room => ({ id, name: id, unread: 0, mentions: 0, ...more })
    const rooms = [room("general", { unread: 4 }), room("quiet"), room("design", { unread: 2 }), room("ops", { unread: 9, muted: true }), room("qa", { unread: 3, mentions: 1, muted: true })]
    expect(roomsWithNews({ rooms }).map((r) => [r.id, roomNews(r)])).toEqual([
      ["design", 2],
      ["qa", 1],
    ])
  })
})
