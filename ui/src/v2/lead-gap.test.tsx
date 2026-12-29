import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"
import type { ReactNode } from "react"
import { renderToReadableStream } from "react-dom/server"
import type { SessionRow } from "@kiwi/core/agent-session.ts"

import { ActContext, AppContext, startNav, type Act, type Ctx } from "~/nav"
import { LeadGap } from "~/v2/lead-gap"
import { LeadRowsContext } from "~/v2/lead-rows"
import { placeRows } from "~/v2/session-rows"

const ECHO = "I replied to your sup in the main chat"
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

const gap = (posts: number[], from: number, to: number | null) =>
  html(
    <LeadRowsContext value={{ code: "c", agent: "atlas", name: "Atlas", rows: placeRows(rows, { posts, asks: [] }, false), working: false, reach: () => {} }}>
      <LeadGap after="jow" from={from} to={to} />
    </LeadRowsContext>
  )

describe("what the main chat draws for the orchestrator", () => {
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
})
