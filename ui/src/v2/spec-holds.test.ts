import { afterEach, describe, expect, test } from "bun:test"

import type { Spec } from "~/model"
import { flushHeld, heldNow } from "~/v2/held"
import {
  consumeNewSpec,
  holdSpecAction,
  holdSpecBatch,
  holdSpecSave,
  requestNewSpec,
  resetSpecHoldsForTest,
  specQuickKind,
  specWaitsOnYou,
  takeRestoredBackNote,
  toggleSpecBox,
  undoSpecAction,
  undoSpecBatch,
  undoSpecBoxes,
  undoSpecSave,
} from "~/v2/spec-holds"
import { wrote } from "~/words"

const spec = (more: Partial<Spec> = {}): Spec => ({
  ask: 150,
  title: wrote("Export CSV"),
  words: wrote("export as csv"),
  by: "jow",
  at: 1000,
  text: wrote("# Export CSV\n\n## Done when\n- [ ] First\n- [ ] Second"),
  v: 1,
  edited: { by: "atlas", at: 1000 },
  edits: 1,
  editors: ["atlas"],
  stage: "draft",
  ready: { by: "atlas", at: 1000, v: 1 },
  backs: [],
  comments: [],
  tasks: [],
  canJudge: true,
  ...more,
})

afterEach(() => {
  for (const h of heldNow()) undoSpecAction("kiwi", Number(h.id.split(":").at(-1)))
  undoSpecBoxes("kiwi", 150)
  undoSpecSave("kiwi", 150)
  resetSpecHoldsForTest()
})

describe("spec holds and quick actions", () => {
  test("specQuickKind returns approve for ready drafts and changed specs, accept for delivered", () => {
    expect(specQuickKind(spec())).toBe("approve")
    expect(specQuickKind(spec({ ready: undefined }))).toBeNull()
    expect(specQuickKind(spec({ stage: "working", changed: true }))).toBe("approve")
    expect(specQuickKind(spec({ stage: "delivered", ready: undefined }))).toBe("accept")
    expect(specQuickKind(spec({ stage: "delivered", canJudge: false }))).toBeNull()
    expect(specWaitsOnYou(spec({ stage: "accepted" }))).toBe(false)
  })

  test("holdSpecAction commits on flush and cancels cleanly on undo", () => {
    let committed = 0
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, label: "Approved" }, () => {
      committed++
    })
    expect(heldNow()).toHaveLength(1)
    expect(undoSpecAction("kiwi", 150)?.kind).toBe("approve")
    expect(heldNow()).toHaveLength(0)
    expect(committed).toBe(0)

    holdSpecAction({ kind: "accept", code: "kiwi", ask: 150, label: "Accepted" }, () => {
      committed++
    })
    flushHeld()
    expect(committed).toBe(1)
  })

  test("undoing a send-back restores the typed note", () => {
    holdSpecAction({ kind: "back", code: "kiwi", ask: 150, label: "Sending back", note: "missing header row" }, () => {})
    undoSpecAction("kiwi", 150)
    expect(takeRestoredBackNote("kiwi", 150)).toBe("missing header row")
    expect(takeRestoredBackNote("kiwi", 150)).toBeNull()
  })

  test("holdSpecBatch holds all items and undoSpecBatch cancels them together", () => {
    const ran: number[] = []
    holdSpecBatch([
      { meta: { kind: "approve", code: "kiwi", ask: 150, label: "Approved" }, commit: () => ran.push(150) },
      { meta: { kind: "accept", code: "kiwi", ask: 170, label: "Accepted" }, commit: () => ran.push(170) },
    ])
    expect(heldNow()).toHaveLength(2)
    expect(undoSpecBatch("kiwi", [150, 170])).toBe(2)
    expect(heldNow()).toHaveLength(0)
    expect(ran).toEqual([])
  })

  test("toggleSpecBox batches multiple ticks into one write and cancels when toggled back", () => {
    const writes: string[] = []
    const s = spec({ stage: "working" })
    const first = toggleSpecBox("kiwi", s, "First", true, "Done when", (text) => writes.push(text))
    expect(first?.allDone).toBe(false)
    expect(heldNow()).toHaveLength(1)

    const second = toggleSpecBox("kiwi", s, "Second", true, "Done when", (text) => writes.push(text))
    expect(second?.allDone).toBe(true)
    expect(heldNow()).toHaveLength(1)

    flushHeld()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain("- [x] First")
    expect(writes[0]).toContain("- [x] Second")

    toggleSpecBox("kiwi", s, "First", true, "Done when", (text) => writes.push(text))
    toggleSpecBox("kiwi", s, "First", false, "Done when", (text) => writes.push(text))
    expect(heldNow()).toHaveLength(0)
  })

  test("holdSpecSave holds the edit and undoSpecSave cancels it", () => {
    const saved: string[] = []
    holdSpecSave("kiwi", 150, "# Updated", "Saved", (text) => saved.push(text))
    expect(heldNow()).toHaveLength(1)
    expect(undoSpecSave("kiwi", 150)).toBe(true)
    expect(heldNow()).toHaveLength(0)
    expect(saved).toEqual([])
  })

  test("requestNewSpec and consumeNewSpec signal the inline composer once", () => {
    expect(consumeNewSpec()).toBe(false)
    requestNewSpec()
    expect(consumeNewSpec()).toBe(true)
    expect(consumeNewSpec()).toBe(false)
  })
})
