import { describe, expect, test } from "bun:test"
import { useRef } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { linked } from "~/chat/linked"
import { useSuggest, type Suggest } from "~/chat/suggest"
import type { Channel, Person } from "~/model"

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

  test("a message body links the mention of a member who left while the channel's nicknames still name them", () => {
    expect(linked("thanks @scout for the export", channel.nicknames, new Set(), 1)).toContain("](kiwi-mention:scout)")
    expect(linked("thanks @scout for the export", new Map(), new Set(), 1)).not.toContain("kiwi-mention:scout")
  })
})
