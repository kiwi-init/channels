import "~/i18n/en/live"
import { afterEach, describe, expect, test } from "bun:test"

import { approveSpec, approveTask } from "~/live/rare"
import { publish, type Run } from "~/live/store"

const sent: unknown[] = []

function open(state: object): void {
  sent.length = 0
  const send = async (body: string, opts: unknown) => {
    sent.push([body, opts])
    return 9
  }
  publish({ code: "c", channel: { code: "c" } as never, run: { code: "c", me: "jow", state, messages: [], roster: [], send } as unknown as Run })
}

afterEach(() => publish(null))

describe("an approval still held isn't sent after somebody else approved", () => {
  test("a spec: the same version goes once, a newer version can still be approved", async () => {
    open({ specs: new Map([[1, { v: 2, approved: { by: "maya", at: 1, v: 2, text: "x" } }]]) })
    await approveSpec("c", 1, 2)
    expect(sent).toEqual([])
    open({ specs: new Map([[1, { v: 3, approved: { by: "maya", at: 1, v: 2, text: "x" } }]]) })
    await approveSpec("c", 1, 3)
    expect(sent).toHaveLength(1)
  })

  test("a task that is done already isn't approved again", async () => {
    open({ tasks: new Map([[7, { id: 7, title: "x", state: "done" }]]) })
    await approveTask("c", 7, true)
    expect(sent).toEqual([])
  })
})
