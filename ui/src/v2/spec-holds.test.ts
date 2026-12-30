import { afterEach, describe, expect, jest, test } from "bun:test"

import type { Spec } from "~/model"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { flushHeld, heldNow, undoHeld } from "~/v2/held"
import {
  consumeNewSpec,
  holdSpecAction,
  holdSpecBatch,
  holdSpecDelete,
  holdSpecSave,
  judging,
  requestNewSpec,
  resetSpecHoldsForTest,
  specQuickKind,
  specWaitsOnYou,
  takeRestoredBackNote,
  toggleSpecBox,
  undoSpecAction,
  undoSpecBatch,
  undoSpecSave,
} from "~/v2/spec-holds"
import { wordsRaw, wrote } from "~/words"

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
  tasks: [],
  canJudge: true,
  ...more,
})

afterEach(() => {
  jest.useRealTimers()
  for (const h of heldNow()) undoHeld(h.id)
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
    expect(specWaitsOnYou(spec({ ready: { by: "atlas", at: 1000, v: 0 } }))).toBe(false)
    expect(specQuickKind(spec({ ready: { by: "atlas", at: 1000, v: 0 } }))).toBeNull()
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

  test("a decision keeps the text from the moment it was pressed, and the person's own held edit and ticks", async () => {
    const seen: (readonly string[])[] = []
    const actions = { judgeSpec: async (_code: string, _ask: number, _verdict: string, texts: readonly string[]) => (seen.push(texts), true) }
    const shown = spec()
    const text = wordsRaw(shown.text)
    await judging(actions, "kiwi", shown, "accepted")()
    expect(seen.at(-1)).toEqual([text, text])
    toggleSpecBox(
      "kiwi",
      shown,
      "First",
      true,
      "Ticked",
      () => text,
      () => {}
    )
    const send = judging(actions, "kiwi", shown, "accepted")
    flushHeld()
    await send()
    expect(seen.at(-1)).toEqual([text, text.replace("[ ] First", "[x] First")])
    holdSpecSave(
      "kiwi",
      150,
      text,
      "# Mine",
      "Saved",
      () => text,
      () => {}
    )
    await judging(actions, "kiwi", shown, "accepted")()
    expect(seen.at(-1)).toEqual([text, "# Mine"])
  })

  test("a send-back that didn't go out gives its note back, unless the person decided again meanwhile", async () => {
    const back = (sent: boolean) => judging({ judgeSpec: async () => sent }, "kiwi", spec(), "back", "missing header row")
    await back(true)()
    expect(takeRestoredBackNote("kiwi", 150)).toBeNull()
    await back(false)()
    expect(takeRestoredBackNote("kiwi", 150)).toBe("missing header row")
    holdSpecAction({ kind: "accept", code: "kiwi", ask: 150, label: "Accepted" }, () => {})
    await back(false)()
    expect(takeRestoredBackNote("kiwi", 150)).toBeNull()
  })

  test("Undo all takes back only the batch it came from", () => {
    const ran: number[] = []
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 120, label: "Approved" }, () => ran.push(120))
    holdSpecBatch([
      { meta: { kind: "approve", code: "kiwi", ask: 150, label: "Approved" }, commit: () => ran.push(150) },
      { meta: { kind: "accept", code: "kiwi", ask: 170, label: "Accepted" }, commit: () => ran.push(170) },
    ])
    expect(heldNow()).toHaveLength(3)
    expect(undoSpecBatch("kiwi", 2)).toBe(0)
    expect(heldNow()).toHaveLength(3)
    expect(undoSpecBatch("kiwi", 1)).toBe(2)
    expect(heldNow().map((h) => h.id)).toEqual(["spec:kiwi:120"])
    flushHeld()
    expect(ran).toEqual([120])
  })

  test("a held decision commits once when its time is up, and never twice", () => {
    jest.useFakeTimers()
    let committed = 0
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, label: "Approved" }, () => committed++)
    jest.advanceTimersByTime(UNDO_HOLD_MS - 1)
    expect(committed).toBe(0)
    jest.advanceTimersByTime(1)
    expect(committed).toBe(1)
    expect(heldNow()).toHaveLength(0)
    jest.advanceTimersByTime(UNDO_HOLD_MS * 2)
    flushHeld()
    expect(committed).toBe(1)
    expect(undoSpecAction("kiwi", 150)).toBeNull()
  })

  test("deciding the same spec again replaces the held decision instead of sending both", () => {
    jest.useFakeTimers()
    const ran: string[] = []
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, label: "Approved" }, () => ran.push("approve"))
    holdSpecAction({ kind: "accept", code: "kiwi", ask: 150, label: "Accepted" }, () => ran.push("accept"))
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["accept"])
  })

  test("a held cancel commits on its timer and a held approve on the same spec does not undo it", () => {
    jest.useFakeTimers()
    const ran: string[] = []
    holdSpecAction({ kind: "cancel", code: "kiwi", ask: 150, label: "Cancelling" }, () => ran.push("cancel"))
    holdSpecAction({ kind: "approve", code: "kiwi", ask: 150, label: "Approved" }, () => ran.push("approve"))
    expect(heldNow()).toHaveLength(2)
    expect(undoSpecAction("kiwi", 150)?.kind).toBe("cancel")
    expect(undoSpecAction("kiwi", 150)?.kind).toBe("approve")
    holdSpecAction({ kind: "cancel", code: "kiwi", ask: 150, label: "Cancelling" }, () => ran.push("cancel"))
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["cancel"])
  })

  test("a held delete leaves the spec page only when the person is still on it", () => {
    jest.useFakeTimers()
    const ran: string[] = []
    let here = true
    holdSpecDelete(
      "kiwi",
      150,
      "Deleting",
      () => ran.push("delete 150"),
      () => here,
      () => ran.push("leave 150")
    )
    holdSpecDelete(
      "kiwi",
      170,
      "Deleting",
      () => ran.push("delete 170"),
      () => here,
      () => ran.push("leave 170")
    )
    jest.advanceTimersByTime(UNDO_HOLD_MS / 2)
    undoSpecAction("kiwi", 170)
    here = false
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["delete 150"])

    here = true
    holdSpecDelete(
      "kiwi",
      150,
      "Deleting",
      () => ran.push("delete again"),
      () => here,
      () => ran.push("leave")
    )
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["delete 150", "delete again", "leave"])
  })

  test("Undo from outside (the palette) clears the held decision and gives back the send-back note", () => {
    holdSpecAction({ kind: "back", code: "kiwi", ask: 150, label: "Sending back", note: "missing header row" }, () => {})
    expect(undoHeld("spec:kiwi:150")?.label).toBe("Sending back")
    expect(undoSpecAction("kiwi", 150)).toBeNull()
    expect(takeRestoredBackNote("kiwi", 150)).toBe("missing header row")
  })

  test("Undo from outside drops held ticks, so the next tick starts from the spec", () => {
    const writes: string[] = []
    const s = spec({ stage: "working" })
    toggleSpecBox(
      "kiwi",
      s,
      "First",
      true,
      "Done when",
      () => wordsRaw(s.text),
      (text) => writes.push(text)
    )
    expect(undoHeld("spec-boxes:kiwi:150")).not.toBeNull()
    toggleSpecBox(
      "kiwi",
      s,
      "Second",
      true,
      "Done when",
      () => wordsRaw(s.text),
      (text) => writes.push(text)
    )
    flushHeld()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain("- [ ] First")
    expect(writes[0]).toContain("- [x] Second")
  })

  test("toggleSpecBox batches ticks into one write and cancels when toggled back", () => {
    const writes: string[] = []
    const s = spec({ stage: "working" })
    const latest = () => wordsRaw(s.text)
    const first = toggleSpecBox("kiwi", s, "First", true, "Done when", latest, (text) => writes.push(text))
    expect(first?.allDone).toBe(false)
    expect(heldNow()).toHaveLength(1)

    const second = toggleSpecBox("kiwi", s, "Second", true, "Done when", latest, (text) => writes.push(text))
    expect(second?.allDone).toBe(true)
    expect(heldNow()).toHaveLength(1)

    flushHeld()
    expect(writes).toHaveLength(1)
    expect(writes[0]).toContain("- [x] First")
    expect(writes[0]).toContain("- [x] Second")

    toggleSpecBox("kiwi", s, "First", true, "Done when", latest, (text) => writes.push(text))
    toggleSpecBox("kiwi", s, "First", false, "Done when", latest, (text) => writes.push(text))
    expect(heldNow()).toHaveLength(0)
  })

  test("a held tick commits on its timer onto the latest text, keeping edits made meanwhile", () => {
    jest.useFakeTimers()
    const writes: string[] = []
    const s = spec({ stage: "working" })
    let latest = wordsRaw(s.text)
    toggleSpecBox(
      "kiwi",
      s,
      "First",
      true,
      "Done when",
      () => latest,
      (text) => writes.push(text)
    )
    latest = latest.replace("# Export CSV", "# Export CSV and TSV")
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(writes).toEqual(["# Export CSV and TSV\n\n## Done when\n- [x] First\n- [ ] Second"])
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(writes).toHaveLength(1)
  })

  test("saving an edit sends held ticks first and keeps them in the saved text", () => {
    jest.useFakeTimers()
    const writes: string[] = []
    const s = spec({ stage: "working" })
    let latest = wordsRaw(s.text)
    const write = (text: string) => {
      writes.push(text)
      latest = text
    }
    toggleSpecBox("kiwi", s, "First", true, "Done when", () => latest, write)
    holdSpecSave("kiwi", 150, wordsRaw(s.text), "# Export CSV\n\nNow with headers.\n\n## Done when\n- [ ] First\n- [ ] Second", "Saved", () => latest, write)
    expect(writes).toEqual(["# Export CSV\n\n## Done when\n- [x] First\n- [ ] Second"])
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(writes.at(-1)).toBe("# Export CSV\n\nNow with headers.\n\n## Done when\n- [x] First\n- [ ] Second")
  })

  test("holdSpecSave holds the edit and undoSpecSave cancels it", () => {
    const saved: string[] = []
    holdSpecSave(
      "kiwi",
      150,
      "# Export CSV",
      "# Updated",
      "Saved",
      () => "# Export CSV",
      (text) => saved.push(text)
    )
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
