import { describe, expect, test } from "bun:test"

import { hear, sharedOnline, type Online } from "@kiwi/channel/online.ts"
import type { Presence } from "@kiwi/core/protocol.ts"

const start = 1_800_000_000_000
const why = "the listen slot for lead in alpha is held by session L"

const presence = (more: Partial<Presence>) => ({ v: 1, type: "presence", from: "lead", client: "daemon", pk: "pk-lead", ts: start, sigOk: true, ...more }) as Presence & { sigOk: boolean }

describe("the member list flags an agent whose listener hasn't armed (#2502)", () => {
  test("a presence whose only change is the failure reaches the view: added, reason updated, cleared", () => {
    const quiet = hear(new Map(), presence({}), start)
    const was = sharedOnline(new Map(), new Map(quiet))
    const failing = sharedOnline(was, new Map(hear(was, presence({ unarmed: { since: start, why } }), start)))
    expect(failing).not.toBe(was)
    expect(failing.get("pk-lead")?.unarmed).toEqual({ since: start, why })
    const updated = sharedOnline(failing, new Map(hear(failing, presence({ unarmed: { since: start, why: "still held" } }), start)))
    expect(updated).not.toBe(failing)
    expect(updated.get("pk-lead")?.unarmed?.why).toBe("still held")
    const cleared: Map<string, Online> = sharedOnline(updated, new Map(hear(updated, presence({}), start)))
    expect(cleared).not.toBe(updated)
    expect(cleared.get("pk-lead")?.unarmed).toBeUndefined()
  })
})
