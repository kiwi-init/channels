import { describe, expect, test } from "bun:test"
import type { ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { agentColor } from "@kiwi/app/avatar-pick.ts"
import { COLORS } from "@kiwi/core/protocol.ts"
import { Avatar } from "~/kit/bits"

const worn = (person: ComponentProps<typeof Avatar>["person"]) => renderToStaticMarkup(<Avatar person={person} />).match(/data-color="([a-z]+)"/)?.[1]

describe("an agent's avatar colour (T623)", () => {
  test("an agent nobody picked a colour for wears one from the palette, the one its name gives on every surface", () => {
    const color = worn({ name: "patient-otter", kind: "agent", presence: "online" })
    expect(COLORS).toContain(color)
    expect(color).toBe(agentColor("patient-otter"))
  })

  test("a picked colour wins, and a person without one still shows none", () => {
    expect(worn({ name: "patient-otter", kind: "agent", presence: "online", color: "teal" })).toBe("teal")
    expect(worn({ name: "jow", kind: "human", presence: "online" })).toBeUndefined()
  })
})
