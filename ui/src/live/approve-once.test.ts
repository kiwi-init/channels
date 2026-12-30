import "~/i18n/en/live"
import { afterEach, describe, expect, test } from "bun:test"

import { fold } from "@kiwi/core/state.ts"
import { approveSpec, judgeSpec } from "~/live/rare"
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

const read = "# Export\n\n## Done when\n- [x] First\n- [ ] Second"
const ticked = read.replace("[ ] Second", "[x] Second")
const reworded = read.replace("Second", "Third")

const spec = (text: string, more: object = {}) => open({ specs: new Map([[1, { v: 3, text, ...more }]]) })

describe.each(["accepted", "back", "dropped"] as const)("a held decision about a spec goes out only for what the person saw: %s", (verdict) => {
  const judge = (seen: readonly string[] = [read]) => judgeSpec("c", 1, verdict, seen, verdict === "back" ? "the header is missing" : undefined)

  test("the same words go, also when a box was ticked meanwhile", async () => {
    spec(read)
    await judge()
    expect(sent).toHaveLength(1)
    spec(ticked)
    await judge()
    expect(sent).toHaveLength(1)
  })

  test("other words, a new box or a box less send nothing, also when the new box is ticked", async () => {
    for (const text of [reworded, `${read}\n- [x] Third`, read.replace("\n- [ ] Second", "")]) {
      spec(text)
      await expect(judge()).rejects.toThrow("nothing was sent. The text of the spec changed after you read it.")
      expect(sent).toEqual([])
    }
  })

  test("a box that was unticked sends nothing", async () => {
    spec(read.replace("[x] First", "[ ] First"))
    await expect(judge()).rejects.toThrow("nothing was sent. A box of the spec was unticked after you read it.")
    expect(sent).toEqual([])
  })

  test("the person's own edit is no change by somebody else", async () => {
    spec(reworded)
    await judge([read, reworded])
    expect(sent).toHaveLength(1)
  })

  test("a spec that is closed or gone meanwhile sends nothing", async () => {
    const other = verdict === "accepted" ? "dropped" : "accepted"
    spec(read, { result: { verdict: other } })
    await expect(judge()).rejects.toThrow(`nothing was sent. The spec was already ${other === "dropped" ? "cancelled" : other}.`)
    open({ specs: new Map() })
    await expect(judge()).rejects.toThrow("nothing was sent. #1 has no spec")
    expect(sent).toEqual([])
  })
})

test("a spec that was already accepted isn't accepted twice", async () => {
  spec(read, { result: { verdict: "accepted", auto: true } })
  await judgeSpec("c", 1, "accepted", [read])
  expect(sent).toEqual([])
})

describe("a held approval goes out only for what the person saw", () => {
  test("a spec: the same version goes once, a newer version can still be approved", async () => {
    open({ specs: new Map([[1, { v: 2, approved: { by: "maya", at: 1, v: 2, text: "x" } }]]) })
    await approveSpec("c", 1, 2)
    expect(sent).toEqual([])
    open({ specs: new Map([[1, { v: 3, approved: { by: "maya", at: 1, v: 2, text: "x" } }]]) })
    await approveSpec("c", 1, 3)
    expect(sent).toHaveLength(1)
  })
})
