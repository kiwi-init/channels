import "~/i18n/en/live"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { fold } from "@kiwi/core/state.ts"
import { approveSpec, deleteSpec, judgeSpec, saveSpec, tickSpec } from "~/live/rare"
import { waits } from "~/live/answering"
import { publish, publishHome, type Run } from "~/live/store"
import { boxesIn, markOf } from "~/specs/boxes"
import { wrote } from "~/words"

const sent: unknown[] = []

const run = (state: object, last = 9) => {
  const send = async (body: string, opts: unknown) => {
    sent.push([body, opts])
    return 9
  }
  return { code: "c", me: "jow", state: { ...fold([], [], 0), ...state }, messages: [{ seq: last }], roster: [], send } as unknown as Run
}

function open(state: object, last?: number): void {
  sent.length = 0
  publish({ code: "c", channel: { code: "c" } as never, run: run(state, last) })
}

beforeEach(() => void (waits.land = 5))
afterEach(() => {
  waits.land = 30_000
  publish(null)
  publishHome("c", null)
})

const read = "# Export\n\n## Done when\n- [x] First\n- [ ] Second"
const ticked = read.replace("[ ] Second", "[x] Second")
const reworded = read.replace("Second", "Third")

const spec = (text: string, more: object = {}) => open({ specs: new Map([[1, { ask: 1, v: 3, text, started: { seq: 2 }, ...more }]]) })
const on = (text = read) => ({ ask: 1, born: 2, text: wrote(text) })

describe.each(["accepted", "back", "dropped"] as const)("a held decision about a spec goes out only for what the person saw: %s", (verdict) => {
  const judge = (seen = read) => judgeSpec("c", on(seen), verdict, verdict === "back" ? "the header is missing" : undefined)

  test("the same words go, also when a box was ticked meanwhile", async () => {
    spec(read)
    await judge()
    expect(sent).toMatchObject([[expect.any(String), { ev: { op: "spec.result", ask: 1, verdict, v: 3 } }]])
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

  test("what the page showed counts, not what was saved before", async () => {
    spec(reworded)
    await judge(reworded)
    expect(sent).toHaveLength(1)
  })

  test("Windows line ends are no change, a tick on any line isn't either, an untick is", async () => {
    const windows = (text: string) => text.replaceAll("\n", "\r\n")
    spec(windows(`${ticked}\n- [x] Third`))
    await judge(windows(`${read}\n- [ ] Third`))
    expect(sent).toHaveLength(1)
    spec(windows(read.replace("[x] First", "[ ] First")))
    await expect(judge(windows(read))).rejects.toThrow("A box of the spec was unticked")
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

test("another spec for the same request gets nothing that was meant for the one before it", async () => {
  spec(read, { started: { seq: 7 } })
  const other = "nothing was sent. Another spec was written for this request meanwhile."
  await expect(judgeSpec("c", on(), "accepted")).rejects.toThrow(other)
  await expect(judgeSpec("c", on(), "dropped")).rejects.toThrow(other)
  await expect(judgeSpec("c", on(), "back", "the header is missing")).rejects.toThrow(other)
  await expect(saveSpec("c", on(), reworded)).rejects.toThrow(other)
  await expect(tickSpec("c", on(), [markOf(boxesIn(read), 1, true)])).rejects.toThrow(other)
  await expect(deleteSpec("c", on())).rejects.toThrow(other)
  expect(sent).toEqual([])
})

test("a note that is too long isn't cut and isn't sent", async () => {
  spec(read)
  await expect(judgeSpec("c", on(), "back", "x".repeat(2001))).rejects.toThrow("2,001 characters: a note is at most 2,000")
  expect(sent).toEqual([])
})

const set = (text: string) => [["spec of #1", { kind: "event", ev: { op: "spec.set", ask: 1, text, v: 3 } }]]

describe("an edit goes out only over the text it was made from", () => {
  test("over the same words it goes, with the version it replaces and the ticks and unticks of others", async () => {
    spec(read.replace("[x] First", "[ ] First").replace("[ ] Second", "[x] Second"))
    await saveSpec("c", on(), `${read}\n\nOnly on Mondays.`)
    expect(sent).toEqual(set("# Export\n\n## Done when\n- [ ] First\n- [x] Second\n\nOnly on Mondays."))
  })

  test("over somebody else's words nothing is written, and neither when a box it renamed was ticked", async () => {
    spec(`${read}\n\nOnly on Mondays.`)
    await expect(saveSpec("c", on(), reworded)).rejects.toThrow("nothing was sent. The text changed meanwhile, and yours is back in the editor.")
    expect(sent).toEqual([])
    spec(ticked)
    await expect(saveSpec("c", on(), reworded)).rejects.toThrow("yours is back in the editor.")
    expect(sent).toEqual([])
    open({ specs: new Map() })
    await expect(saveSpec("c", on(), reworded)).rejects.toThrow("nothing was sent. #1 has no spec")
    expect(sent).toEqual([])
  })

  test("an edit the channel refused counts as not saved", async () => {
    open({ specs: new Map([[1, { ask: 1, v: 3, text: read, started: { seq: 2 } }]]), rejected: new Map([[9, "it changed since that version"]]) })
    await expect(saveSpec("c", on(), reworded)).rejects.toThrow("it was sent, but the channel refused it. it changed since that version")
  })

  test("out of time or with the channel closed it isn't known yet, until the channel shows it", async () => {
    const specs = new Map([[1, { ask: 1, v: 3, text: read, started: { seq: 2 } }]])
    for (const rejected of [new Map(), new Map([[9, "too late"]])]) {
      open({ specs }, 8)
      const saved = await saveSpec("c", on(), reworded)
      if (saved.kind !== "unsure") throw new Error(`it counts as ${saved.kind}`)
      publish(null)
      let known: boolean | undefined
      void saved.known.then((landed) => (known = landed))
      await Bun.sleep(10)
      expect(known).toBeUndefined()
      publishHome("c", { channel: { code: "c" } as never, run: run({ specs, rejected }) })
      await Bun.sleep(1)
      expect(known).toBe(rejected.size === 0)
      publishHome("c", null)
    }
  })
})

describe("a tick is one box on or off, put on the text as it is then", () => {
  const second = markOf(boxesIn(read), 1, true)

  test("other words stay, also in a channel that isn't the open one any more", async () => {
    sent.length = 0
    const specs = new Map([[1, { ask: 1, v: 3, text: `${read}\n\nOnly on Mondays.`, started: { seq: 2 } }]])
    publishHome("c", { channel: { code: "c" } as never, run: run({ specs }) })
    await tickSpec("c", on(), [second])
    expect(sent).toEqual(set(`${ticked}\n\nOnly on Mondays.`))
  })

  test("a box that is gone is refused, also when another one holds its words", async () => {
    spec(read.replace("Second", "Not the Second"))
    await expect(tickSpec("c", on(), [second])).rejects.toThrow("The box “Second” isn't there any more")
    expect(sent).toEqual([])
  })

  test("a box that is already so sends nothing", async () => {
    spec(ticked)
    expect(await tickSpec("c", on(), [second])).toEqual({ kind: "landed" })
    expect(sent).toEqual([])
  })
})

test("a spec that was already accepted isn't accepted twice", async () => {
  spec(read, { result: { verdict: "accepted", auto: true } })
  await judgeSpec("c", on(), "accepted")
  expect(sent).toEqual([])
})

describe("an approval goes out only for the words the person saw", () => {
  const approval = (v: number) => [["approved the spec of #1", { kind: "event", ev: { op: "spec.approve", ask: 1, v } }]]

  test("for the version that has them now, also when a box was ticked or the person's own save came first", async () => {
    spec(ticked, { v: 4, approved: { by: "maya", at: 1, v: 3, text: read } })
    await approveSpec("c", on())
    expect(sent).toEqual(approval(4))
  })

  test("not twice for one version", async () => {
    spec(read, { approved: { by: "maya", at: 1, v: 3, text: read } })
    expect(await approveSpec("c", on())).toEqual({ kind: "landed" })
    expect(sent).toEqual([])
  })

  test("not for other words, a new spec or one that is closed", async () => {
    spec(reworded)
    await expect(approveSpec("c", on())).rejects.toThrow("nothing was sent. The text of the spec changed after you read it.")
    spec(read, { started: { seq: 7 } })
    await expect(approveSpec("c", on())).rejects.toThrow("Another spec was written for this request meanwhile.")
    spec(read, { result: { verdict: "dropped" } })
    await expect(approveSpec("c", on())).rejects.toThrow("nothing was sent. The spec was already cancelled.")
    expect(sent).toEqual([])
  })
})
