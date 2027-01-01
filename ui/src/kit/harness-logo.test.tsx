import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import { Avatar } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { LOGOS } from "~/kit/logos"

const agent = { name: "atlas", kind: "agent", harness: "claude", presence: "online" } as const

describe("an agent shows as its harness logo, never a face", () => {
  test("an agent's avatar is its harness mark, in its brand's colour", () => {
    const html = renderToStaticMarkup(<Avatar person={agent} />)
    expect(html).toContain('class="harness-logo is-brand"')
    expect(html).toContain('data-harness="claude"')
    expect(html).toContain("color:#d97757")
    expect(html).not.toContain("face")
    expect(html).not.toContain("<image")
    expect(html).not.toContain("--c-")
  })

  test("a harness with no mark gets the agent icon, not a letter or a face", () => {
    const html = renderToStaticMarkup(<HarnessLogo harness={"other" as never} />)
    expect(html).not.toContain("harness-logo")
    expect(html).toContain("<svg")
  })

  test("every mark is one shape list, drawn once", () => {
    for (const [harness, paths] of Object.entries(LOGOS)) expect([harness, new Set(paths.map((p) => p.d)).size]).toEqual([harness, paths.length])
  })
})
