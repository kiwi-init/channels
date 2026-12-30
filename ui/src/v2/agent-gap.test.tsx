import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import type { ReactNode } from "react"
import { renderToReadableStream } from "react-dom/server"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import { ActContext, AppContext, startNav, type Act, type Ctx } from "~/nav"
import { AgentGap } from "~/v2/agent-gap"
import { AgentRowsContext, type AgentRows } from "~/v2/agent-rows"
import { placeRows } from "~/v2/session-rows"

const ECHO = "I replied to your sup"
const rows: SessionRow[] = [
  { id: "p", at: 2, kind: "prompt", text: "A message waits" },
  { id: "t", at: 3, kind: "tool", does: "run", tool: "Bash", state: "done", about: "kiwi reply 1" },
  { id: "x", at: 6, kind: "text", text: ECHO },
]

const html = async (node: ReactNode): Promise<string> => {
  const stream = await renderToReadableStream(
    <AppContext.Provider value={{ app: { harnesses: [], actions: {} }, nav: startNav("c"), go: () => {} } as unknown as Ctx}>
      <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>{node}</ActContext.Provider>
    </AppContext.Provider>
  )
  await stream.allReady
  return (await new Response(stream).text()).replaceAll("<!-- -->", "")
}

const base = { code: "c", agent: "atlas", name: "Atlas", ready: true, working: false, names: new Map(), tasks: new Set<number>(), more: false, reach: () => {}, earlier: () => {} }

const gap = (posts: number[], from: number, to: number | null, more: Partial<AgentRows> = {}) =>
  html(
    <AgentRowsContext value={{ ...base, rows: placeRows(rows, { posts, asks: [] }, false), ...more }}>
      <AgentGap after="jow" from={from} to={to} empty={<i>nothing yet</i>} />
    </AgentRowsContext>
  )

describe("what an agent's chat draws between messages", () => {
  test("a reply shows with a closed fold before it, and nothing after it", async () => {
    const before = await gap([5], 1, 5)
    expect(before).toContain("Atlas · 1 step")
    expect(before).toContain('aria-expanded="false"')
    expect(before).not.toContain(ECHO)
    expect(await gap([5], 5, null)).not.toContain(ECHO)
  })

  test("a turn that posted nothing shows its text", async () => {
    expect(await gap([], 1, null)).toContain(ECHO)
  })

  test("a chat with no messages shows the whole session, and its opening words only when there is none", async () => {
    expect(await gap([], 0, null)).not.toContain("nothing yet")
    expect(await gap([], 0, null, { rows: [] })).toContain("nothing yet")
    expect(await gap([], 0, null, { rows: [], ready: false })).toBe("")
  })

  test("a session read in part offers the rest where it is cut", async () => {
    expect(await gap([], 0, null, { more: true })).toContain("Show earlier")
    expect(await gap([5], 5, null, { more: true })).not.toContain("Show earlier")
    expect(await gap([5], 0, 1, { more: true })).not.toContain("Show earlier")
  })
})
