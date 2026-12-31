import "~/i18n/en/v2"
import { describe, expect, test } from "bun:test"

import type { HomeChannel } from "~/model"
import { needsItems } from "~/v2/palette"
import { wrote } from "~/words"

const home = (code: string, asks: HomeChannel["asks"], loading?: true): HomeChannel => ({
  code,
  title: code.toUpperCase(),
  lead: null,
  leadName: null,
  asks,
  doneToday: 0,
  red: 0,
  agents: [],
  ...(loading ? { loading } : {}),
})

const calls: unknown[][] = []
const answers = {
  answerQuestion: (...a: unknown[]) => void calls.push(["question", ...a]),
  answerPermission: (...a: unknown[]) => void calls.push(["permission", ...a]),
  approveTask: (...a: unknown[]) => calls.push(["task", ...a]) > 0,
  approveSpec: async (...a: unknown[]) => {
    calls.push(["spec", ...a])
    return { kind: "landed" } as const
  },
}

describe("the palette lists what needs you, with its answers in the row", () => {
  const all = [
    home("other", [
      {
        id: "9",
        at: 1,
        what: "win asks",
        text: "Ship it?",
        act: {
          kind: "options",
          options: [
            { shown: "Yes", answer: "yes" },
            { shown: "No", answer: "no" },
          ],
        },
      },
    ]),
    home("here", [
      { id: "1", at: 2, what: "cobalt wants to edit a file", text: "a.ts", act: { kind: "allow" } },
      { id: "2", at: 3, what: "Review T4", text: "Icons", act: { kind: "approve-task", task: 4, on: { seen: 4, round: 2, at: "abc" } } },
      { id: "3", at: 4, what: "Approve spec #7", text: "Palette", act: { kind: "approve-spec", spec: { ask: 7, born: 8, text: wrote("# Palette") } } },
      { id: "4", at: 5, what: "Wants to join", text: "nova", act: { kind: "open" } },
    ]),
    home("loading", [{ id: "5", at: 6, what: "x", text: "y", act: { kind: "allow" } }], true),
  ]

  test("the open channel's asks come first, other channels say where they are, and loading ones wait", () => {
    const items = needsItems(all, "here", answers, () => {})
    expect(items.map((i) => i.key)).toEqual(["here:1", "here:2", "here:3", "here:4", "other:9"])
    expect(items.map((i) => i.note)).toEqual([undefined, undefined, undefined, undefined, "OTHER"])
    expect(items.every((i) => i.group === "needs")).toBe(true)
  })

  test("a spec isn't approved from here while the person's own edit of it is on its way", () => {
    const saving = (code: string, spec: { born: number }) => code === "here" && spec.born === 8
    expect(needsItems(all, "here", answers, () => {}, saving).map((i) => i.acts?.length)).toEqual([2, 1, 0, 0, 2])
  })

  test("each answer button sends that ask's own answer", async () => {
    calls.length = 0
    const items = needsItems(all, "here", answers, () => {})
    const labels = items.map((i) => i.acts?.map((a) => a.label) ?? [])
    expect(labels).toEqual([["Allow", "Deny"], ["Approve"], ["Approve"], [], ["Yes", "No"]])
    for (const item of items) for (const act of item.acts ?? []) act.hold((send) => send(item.decides?.on))()
    await Bun.sleep(1)
    expect(calls).toEqual([
      ["permission", "here", "1", true],
      ["permission", "here", "1", false],
      ["task", "here", 4, true, { seen: 4, round: 2, at: "abc" }],
      ["question", "other", "9", "yes"],
      ["question", "other", "9", "no"],
      ["spec", "here", { ask: 7, born: 8, text: wrote("# Palette") }],
    ])
  })

  test("the row itself opens that channel's Needs you", () => {
    const opened: string[] = []
    const items = needsItems(all, "here", answers, (code) => opened.push(code))
    items.at(-1)?.run()
    expect(opened).toEqual(["other"])
  })
})
