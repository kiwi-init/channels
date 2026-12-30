import "~/i18n/en/live"
import { afterEach, describe, expect, test } from "bun:test"

import { fold } from "@kiwi/core/state.ts"
import { approveSeen, approveSpec } from "~/live/rare"
import { publish, type Run } from "~/live/store"

const sent: unknown[] = []

function open(state: object): void {
  sent.length = 0
  const send = async (body: string, opts: unknown) => {
    sent.push([body, opts])
    return 9
  }
  publish({ code: "c", channel: { code: "c" } as never, run: { code: "c", me: "jow", state: { ...fold([], [], 0), ...state }, messages: [], roster: [], send } as unknown as Run })
}

afterEach(() => publish(null))

describe("a held approval goes out only for what the person saw", () => {
  test("a spec: the same version goes once, a newer version can still be approved", async () => {
    open({ specs: new Map([[1, { v: 2, approved: { by: "maya", at: 1, v: 2, text: "x" } }]]) })
    await approveSpec("c", 1, 2)
    expect(sent).toEqual([])
    open({ specs: new Map([[1, { v: 3, approved: { by: "maya", at: 1, v: 2, text: "x" } }]]) })
    await approveSpec("c", 1, 3)
    expect(sent).toHaveLength(1)
  })

  const review = (state: string, n: number, at: string, result = "open") => ({
    tasks: new Map([[7, { id: 7, title: "x", state, owner: "maya", rounds: [{ n, at, by: "maya", seq: 1, ts: 1, result: { kind: result } }], notes: [], workedBy: [] }]]),
  })
  const seen = { n: 1, commit: "aaaaaaa" }

  test("a review goes out at the round and commit the person saw", async () => {
    open(review("review", 1, "aaaaaaa"))
    await approveSeen("c", 7, seen)
    expect(sent[0]).toEqual(["T7 approved", expect.objectContaining({ ev: expect.objectContaining({ verdict: "approved", round: 1, at: "aaaaaaa" }) })])
  })

  const cases: [string, object][] = [
    ["a new round", review("review", 2, "bbbbbbb")],
    ["another commit in the same round", review("review", 1, "bbbbbbb")],
    ["work that lands already", review("landing", 1, "aaaaaaa", "approved")],
    ["a task that is done", review("done", 1, "aaaaaaa", "approved")],
    ["a task that was deleted", { tasks: new Map() }],
  ]
  test.each(cases)("%s isn't approved, and the person is told", async (_, state) => {
    open(state)
    await expect(approveSeen("c", 7, seen)).rejects.toThrow("T7 changed or closed after you saw it")
    expect(sent).toEqual([])
  })
})
