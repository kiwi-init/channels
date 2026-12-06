import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { Channel, Task } from "~/model"
import { AppContext, type Ctx } from "~/nav"
import { NowCard } from "~/tasks/now"
import { wrote } from "~/words"

const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage")

beforeAll(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: { getItem: () => "0", setItem: () => {} } })
})

afterAll(() => {
  if (before) Object.defineProperty(globalThis, "localStorage", before)
  else Reflect.deleteProperty(globalThis, "localStorage")
})

const done = (id: number, title: string): Task => ({
  id,
  title: wrote(title),
  status: "done",
  createdBy: "jow",
  createdAt: 0,
  updatedAt: Date.now(),
  notes: [],
  rounds: [],
  history: [],
  archived: false,
})

const channel = {
  code: "c",
  title: "c",
  youOwn: true,
  you: "jow",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [],
  nicknames: new Map([["gentle-otter", "opus-coder"]]),
  messages: [],
  tasks: [done(1, "Pair with @gentle-otter on export"), done(2, "Ship the CSV")],
  asks: [],
  connection: "live",
} as unknown as Channel

describe("Now's done-today line names agents by nickname (#1763)", () => {
  test("every title reads as text, by nickname", () => {
    const html = renderToStaticMarkup(
      <AppContext.Provider value={{ app: { channel }, go: () => {} } as unknown as Ctx}>
        <NowCard channel={channel} />
      </AppContext.Provider>
    )
    expect(html).toContain("Pair with @opus-coder on export")
    expect(html).toContain("Ship the CSV")
    expect(html).not.toContain("gentle-otter")
  })
})

describe("Now names who holds up the most work (flow step 2)", () => {
  const render = (c: Channel) =>
    renderToStaticMarkup(
      <AppContext.Provider value={{ app: { channel: c }, go: () => {} } as unknown as Ctx}>
        <NowCard channel={c} />
      </AppContext.Provider>
    )

  const held = (id: number, move: "answer" | "work"): Task => ({ ...done(id, "Wait"), status: "doing", mover: { kind: "member", name: "gentle-otter", move } })

  test("a member holding two or more tasks shows by nickname, with the tasks", () => {
    const html = render({ ...channel, tasks: [...channel.tasks, held(4, "answer"), held(3, "answer"), held(5, "work")] } as Channel)
    expect(html).toContain("Waiting on")
    expect(html).toContain('opus-coder · <span class="num">T3, T4</span>')
  })

  test("no line when nobody holds up two tasks, or the moves are the owner's own work", () => {
    expect(render(channel)).not.toContain("Waiting on")
    expect(render({ ...channel, tasks: [held(3, "answer"), held(4, "work"), held(5, "work")] } as Channel)).not.toContain("Waiting on")
  })
})
