import { describe, expect, test } from "bun:test"
import { useRef } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { InlineText } from "~/chat/inline-text"
import { useSuggest, type Suggest } from "~/chat/suggest"
import type { Channel, Person } from "~/model"
import { ActContext, AppContext, type Act, type Ctx } from "~/nav"

const person = (name: string, presence: Person["presence"], left = false): Person => ({
  name,
  kind: "agent",
  owner: false,
  you: false,
  presence,
  ...(left ? { left: true } : {}),
})

const channel = {
  code: "c",
  you: "jow",
  people: [person("scribe", "online"), person("sleeper", "offline")],
  former: [person("scout", "offline", true)],
  nicknames: new Map([["scout", "scout"]]),
  messages: [],
  tasks: [],
  specs: [],
} as unknown as Channel

function offered(text: string): string[] {
  const out: { s: Suggest | null } = { s: null }
  function Probe() {
    const area = useRef<HTMLTextAreaElement>(null)
    out.s = useSuggest({ channel, id: "probe", text, area, onText: () => {} })
    return null
  }
  renderToStaticMarkup(<Probe />)
  return out.s!.people.map((p) => p.name)
}

describe("the @ picker offers only current members (#2731)", () => {
  test("a member who left isn't offered; a current member who is offline is", () => {
    expect([offered("ask @sc"), offered("ask @sl"), offered("ask @s")]).toEqual([["scribe"], ["sleeper"], ["scribe", "sleeper"]])
  })

  test("an old message that mentions a member who left still renders the mention", () => {
    const html = renderToStaticMarkup(
      <AppContext.Provider value={{ app: { channel }, go: () => {} } as unknown as Ctx}>
        <ActContext.Provider value={{ actions: {}, go: () => {}, toast: () => {} } as unknown as Act}>
          <InlineText text="thanks @scout for the export" channel={channel} />
        </ActContext.Provider>
      </AppContext.Provider>
    )
    expect(html).toContain("@scout")
  })
})
