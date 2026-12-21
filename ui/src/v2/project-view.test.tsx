import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import { renderToReadableStream } from "react-dom/server"

import { t } from "~/i18n/i18n"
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

async function drawn(c: Channel): Promise<string> {
  const stream = await renderToReadableStream(
    <AppContext.Provider value={{ app: { harnesses: [], actions: {} }, nav: {}, go: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>
        <ProjectView channel={c} jump={null} />
      </ActContext.Provider>
    </AppContext.Provider>
  )
  await stream.allReady
  return new Response(stream).text()
}

const PROMPT = t("v2.new.start.title").replace("'", "&#x27;")

describe("the start screen waits until the channel is known to have no coordinator", () => {
  test("a channel that is loading draws the loading state, with no start prompt", async () => {
    const html = await drawn(channel({ people: [], connection: "connecting", loading: true, rosterPending: true }))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(PROMPT)
  })

  test("a live channel whose roster never came in keeps loading, with no start prompt", async () => {
    const html = await drawn(channel({ people: [], rosterPending: true }))
    expect(html).toContain('role="status"')
    expect(html).not.toContain(PROMPT)
  })

  test("a channel whose roster is in and names no coordinator can start one, behind or reconnecting too", async () => {
    expect(await drawn(channel({}))).toContain(PROMPT)
    expect(await drawn(channel({ behind: true }))).toContain(PROMPT)
    expect(await drawn(channel({ behind: true, connection: "reconnecting" }))).toContain(PROMPT)
  })

  test("a coordinator that is already known shows at once, loading or not", () => {
    const known = { lead: heron.name, people: [jow, heron] }
    expect(coordinatorSeat(channel({ ...known, connection: "connecting", loading: true }))).toEqual({ kind: "filled", who: heron })
    expect(coordinatorSeat(channel(known))).toEqual({ kind: "filled", who: heron })
  })
})
