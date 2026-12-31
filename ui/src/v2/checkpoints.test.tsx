import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"

import type { App, Channel, CheckpointRound } from "~/model"
import { AppContext, startNav, type Ctx } from "~/nav"
import { clock } from "~/kit/time"
import { Checkpoints } from "~/v2/checkpoints"

const at = Date.UTC(2026, 11, 14, 9, 30)
const round: CheckpointRound = {
  at,
  agents: [
    { name: "atlas", state: "saved" },
    { name: "win", state: "pending", tasks: [4, 9], lead: true },
    { name: "pixel", state: "unreachable" },
  ],
} as unknown as CheckpointRound

const drawn = (more: Partial<Channel>): string => {
  const channel = { code: "c", people: [{ name: "win", kind: "agent" }], nicknames: new Map([["win", "Win"]]), ...more } as unknown as Channel
  const ctx: Ctx = { app: { actions: {} } as unknown as App, nav: startNav("c"), go: () => {}, toast: () => {} }
  return renderToStaticMarkup(
    <AppContext value={ctx}>
      <Checkpoints channel={channel} />
    </AppContext>
  )
}
const lines = (html: string): string[] => [...html.matchAll(/<li>([^<]*)<\/li>/g)].map((m) => (m[1] ?? "").replaceAll("&#x27;", "'"))

test("the round says when it was asked, how many saved, and who still owes what", () => {
  expect(lines(drawn({ checkpoints: round }))).toEqual([`Asked at ${clock(at)}`, "1 saved", "Win still has to save: T4, T9, the channel", "pixel wasn't running"])
  expect(lines(drawn({ checkpoints: { ...round, daily: true } }))[0]).toBe(`Asked at ${clock(at)}, as every day`)
})

test("before any round there is only the button, and without agents nothing", () => {
  expect(drawn({})).toContain("Ask every agent for a checkpoint")
  expect(lines(drawn({}))).toEqual([])
  expect(drawn({ people: [{ name: "gone", kind: "agent", left: true }] as unknown as Channel["people"] })).toBe("")
})
