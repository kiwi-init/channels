import { describe, expect, test } from "bun:test"
import type { ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { agentColor } from "@kiwi/app/avatar-pick.ts"
import { COLORS } from "@kiwi/core/protocol.ts"
import { fold, type Roster } from "@kiwi/core/state.ts"
import { Avatar } from "~/kit/bits"
import { peopleOf } from "~/live/map"

const worn = (person: ComponentProps<typeof Avatar>["person"]) => renderToStaticMarkup(<Avatar person={person} />).match(/data-color="([a-z]+)"/)?.[1]

describe("an agent's avatar colour (T623)", () => {
  test("an agent nobody picked a colour for wears one from the palette, the one its name gives on every surface", () => {
    const color = worn({ name: "patient-otter", kind: "agent", presence: "online" })
    expect(COLORS).toContain(color)
    expect(color).toBe(agentColor("patient-otter"))
  })

  test("the channel's auto colour beats the name's, a picked colour beats both, and a person without one shows none", () => {
    expect(worn({ name: "patient-otter", kind: "agent", presence: "online", autoColor: "brown" })).toBe("brown")
    expect(worn({ name: "patient-otter", kind: "agent", presence: "online", autoColor: "brown", color: "teal" })).toBe("teal")
    expect(worn({ name: "jow", kind: "human", presence: "online" })).toBeUndefined()
  })

  test("two agents in one channel whose names give the same colour wear different ones; the first to join keeps its own", () => {
    const roster: Roster = [
      { name: "jow", pk: "pk-jow", owner: true, at: 0, active: true, kind: "human" },
      { name: "win", pk: "pk-win", owner: false, at: 1, active: true, kind: "agent" },
      { name: "nova", pk: "pk-nova", owner: false, at: 2, active: true, kind: "agent" },
    ]
    const people = peopleOf(fold([], roster, 0), roster, new Map(), "jow", new Map())
    const by = (name: string) => people.find((p) => p.name === name)
    expect(by("win")?.autoColor).toBe(agentColor("win"))
    expect(by("nova")?.autoColor).not.toBe(by("win")?.autoColor)
    expect(by("jow")?.autoColor).toBeUndefined()
    expect(by("win")?.color).toBeUndefined()
  })
})
