import { describe, expect, test } from "bun:test"
import type { QuestionAsk } from "~/model"
import { askDelete, commitHeld, deleteWithUndo, undoHeld } from "~/chat/editing"
import { heldAnswer, heldStillOpen, restoreHeldDraft, sendHeldAnswer } from "~/v2/deck"
import { openDecisions, optionParts } from "~/v2/parts"
import { wrote } from "~/words"

const ask = (id: string, more: Partial<QuestionAsk> = {}): QuestionAsk => ({
  kind: "question",
  id,
  from: "atlas",
  at: Number(id),
  text: wrote(`Question ${id}?`),
  label: "Decision for you",
  options: ["A: yes", "B: no"].map(wrote),
  holds: [],
  ...more,
})

describe("the decisions the composer can answer", () => {
  test("open choices for you in the chat, oldest first", () => {
    const asks = [ask("3"), ask("1"), ask("2", { answer: { text: wrote("A: yes"), by: "jow", at: 5, shownIn: "card" } })]
    expect(openDecisions({ asks, you: "jow" }).map((a) => a.id)).toEqual(["1", "3"])
  })

  test("steps, browser handoffs, free questions, task threads and asks for someone else stay on their cards", () => {
    const asks = [
      ask("1", { options: [] }),
      ask("2", { step: { why: "sign in", needsPerson: "jow" } }),
      ask("3", { handoff: { url: "https://x", label: "x", expiresAt: 9 } }),
      ask("4", { task: 7 }),
      ask("5", { askedOf: ["maya"] }),
      ask("6", { closed: { by: "atlas", at: 1 } }),
      ask("7", { askedOf: ["jow"] }),
    ]
    expect(openDecisions({ asks, you: "jow" }).map((a) => a.id)).toEqual(["7"])
  })

  test("a chip shows its letter once, not the A: the agent wrote", () => {
    expect(optionParts("A: ship it today", 0)).toEqual({ letter: "A", label: "ship it today" })
    expect(optionParts("b) wait", 1)).toEqual({ letter: "B", label: "wait" })
    expect(optionParts("Keep it a week", 0)).toEqual({ letter: "A", label: "Keep it a week" })
  })
})

describe("a decision waits for Undo and never sends twice", () => {
  test("Undo restores the typed draft that picking it cleared", () => {
    let text = "Maybe C"
    const draft = {
      text,
      clear: () => {
        text = ""
      },
      restore: (value: string) => {
        text = value
      },
    }
    const held = heldAnswer("1", "Maybe C", "“Maybe C”", 1000, "Maybe C")
    draft.clear()
    expect(text).toBe("")
    restoreHeldDraft(draft, held)
    expect(text).toBe("Maybe C")
  })

  test("a plain choice has no draft to put back", () => {
    let restored = 0
    const held = heldAnswer("1", "A: yes", "A · yes", 1000)
    restoreHeldDraft({ text: "", clear() {}, restore: () => restored++ }, held)
    expect(held.draft).toBeUndefined()
    expect(restored).toBe(0)
  })

  test("a timer or unmount cleanup skips an ask that already closed or was answered", () => {
    const sent: string[] = []
    const answer = (code: string, ask: string, text: string) => sent.push(`${code}:${ask}:${text}`)
    const open = { state: { openAsks: [{ seq: 1 }] } }
    const closed = { state: { openAsks: [] } }
    sendHeldAnswer(open, "c", "1", "A: yes", answer)
    sendHeldAnswer(closed, "c", "1", "B: no", answer)
    sendHeldAnswer(null, "c", "2", "A: yes", answer)
    expect(sent).toEqual(["c:1:A: yes", "c:2:A: yes"])
    expect(heldStillOpen(open, "1")).toBe(true)
    expect(heldStillOpen(closed, "1")).toBe(false)
  })
})

describe("a delete waits for Undo", () => {
  test("it sends after the hold, Undo drops it, and a second delete sends the first at once", () => {
    const sent: number[] = []
    deleteWithUndo((_, seq) => sent.push(seq))
    askDelete("c", 1)
    expect(sent).toEqual([])
    undoHeld()
    commitHeld()
    expect(sent).toEqual([])
    askDelete("c", 2)
    askDelete("c", 3)
    expect(sent).toEqual([2])
    commitHeld()
    expect(sent).toEqual([2, 3])
    deleteWithUndo(null)
  })
})
