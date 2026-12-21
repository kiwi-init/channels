import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { Channel, Person } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"
import { coordinatorSeat } from "~/v2/parts"
import { ProjectView } from "~/v2/shell"

const jow: Person = { name: "jow", kind: "human", owner: true, you: true, presence: "online", lastSeen: 1, joined: 1, messages: 0 }
const heron: Person = { ...jow, name: "calm-heron", kind: "agent", owner: false, you: false }

const channel = (more: Partial<Channel>): Channel => ({
  code: "c",
  title: "c",
  youOwn: true,
  you: "jow",
  repos: [],
  rooms: [],
  directs: [],
  theirs: [],
  people: [jow],
  nicknames: new Map(),
  messages: [],
  tasks: [],
  taskGroups: [],
  asks: [],
  connection: "live",
  ...more,
})

const drawn = (c: Channel): string =>
  renderToStaticMarkup(
    <AppContext.Provider value={{ app: { actions: {} }, nav: {}, go: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>
        <ProjectView channel={c} jump={null} />
      </ActContext.Provider>
    </AppContext.Provider>
  )

const FIRST_OPEN = channel({ people: [], connection: "connecting", loading: true })
const KEPT_COPY = channel({ connection: "connecting", behind: true })

describe("the start screen waits until the channel is known to have no coordinator", () => {
  test("a channel that is loading, or only read from this device's copy, draws the loading state", () => {
    expect(drawn(FIRST_OPEN)).toContain('role="status"')
    expect(drawn(KEPT_COPY)).toContain('role="status"')
    expect(drawn(channel({}))).not.toContain('role="status"')
  })

  test("a channel that opened with no coordinator can start one, even while its last messages are still coming", () => {
    expect(coordinatorSeat(channel({}))).toEqual({ kind: "empty" })
    expect(coordinatorSeat(channel({ behind: true }))).toEqual({ kind: "empty" })
    expect(coordinatorSeat(channel({ connection: "reconnecting" }))).toEqual({ kind: "empty" })
  })

  test("a coordinator that is already known shows at once, loading or not", () => {
    const known = { lead: heron.name, people: [jow, heron] }
    expect(coordinatorSeat(channel({ ...known, connection: "connecting", loading: true }))).toEqual({ kind: "filled", who: heron })
    expect(coordinatorSeat(channel(known))).toEqual({ kind: "filled", who: heron })
  })
})
