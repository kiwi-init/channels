import { afterEach, describe, expect, jest, test } from "bun:test"

import type { Spec, SpecRead, SpecSent } from "~/model"
import "~/i18n/en/specs"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { onAnnounce } from "~/kit/toasts"
import { applyMarks, carryBoxes, sameWords, type BoxMark } from "~/specs/boxes"
import { flushHeld, heldNow, undoHeld } from "~/v2/held"
import {
  approving,
  consumeNewSpec,
  holdSpecAction,
  holdSpecBatch,
  holdSpecDelete,
  holdSpecSave,
  judging,
  requestNewSpec,
  resetSpecHoldsForTest,
  specSaveOnItsWay,
  specQuickKind,
  specWaitsOnYou,
  takeRestoredBackNote,
  takeReturnedEdit,
  toggleSpecBox,
  undoSpecAction,
  undoSpecBatch,
  undoSpecSave,
} from "~/v2/spec-holds"
import { wordsRaw, wrote } from "~/words"

const spec = (more: Partial<Spec> = {}): Spec => ({
  ask: 150,
  born: 151,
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

const at = (ask: number) => ({ ask, born: ask + 1 })
const turns = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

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
    holdSpecAction({ kind: "approve", code: "kiwi", ...at(150), label: "Approved" }, () => {
      committed++
    })
    expect(heldNow()).toHaveLength(1)
    expect(undoSpecAction("kiwi", at(150))?.kind).toBe("approve")
    expect(heldNow()).toHaveLength(0)
    expect(committed).toBe(0)

    holdSpecAction({ kind: "accept", code: "kiwi", ...at(150), label: "Accepted" }, () => {
      committed++
    })
    flushHeld()
    expect(committed).toBe(1)
  })

  test("undoing a send-back restores the typed note", () => {
    holdSpecAction({ kind: "back", code: "kiwi", ...at(150), label: "Sending back", note: "missing header row" }, () => {})
    undoSpecAction("kiwi", at(150))
    expect(takeRestoredBackNote("kiwi", spec())).toBe("missing header row")
    expect(takeRestoredBackNote("kiwi", spec())).toBeNull()
  })

  const mine = "# Export CSV\n\nMine.\n\n## Done when\n- [ ] First\n- [ ] Second"
  const theirs = "# Export CSV\n\nTheirs.\n\n## Done when\n- [ ] First\n- [ ] Second"

  const landed: SpecSent = { kind: "landed" }
  const unsent: SpecSent = { kind: "unsent" }

  function channel(shown = spec()) {
    const now = { text: wordsRaw(shown.text), online: true, saving: Promise.resolve() }
    const judged: string[] = []
    const judgeSpec = async (_code: string, read: SpecRead, verdict: string) => {
      if (!now.online || !sameWords(wordsRaw(read.text), now.text)) return unsent
      judged.push(verdict)
      return landed
    }
    const save = (text: string, from = wordsRaw(shown.text)) =>
      holdSpecSave("kiwi", shown, text, from, "Saved", async (read, edited) => {
        await now.saving
        const joined = carryBoxes(wordsRaw(read.text), now.text, edited)
        if (!now.online || joined === null) return unsent
        now.text = joined
        return landed
      })
    const press = (verdict: "accepted" | "dropped", more: Partial<Spec> = {}) =>
      holdSpecAction({ kind: verdict === "accepted" ? "accept" : "cancel", code: "kiwi", ...at(150), label: verdict }, judging({ judgeSpec }, "kiwi", { ...shown, ...more }, verdict))
    return { now, judged, save, press, judgeSpec }
  }
  const settle = async () => {
    flushHeld()
    await turns()
  }

  test("a decision over the person's own held edit goes once that edit is in", async () => {
    const c = channel()
    c.save(mine)
    c.press("accepted")
    await settle()
    expect(c.now.text).toBe(mine)
    expect(c.judged).toEqual(["accepted"])
  })

  test("somebody else's text before the press: the held edit isn't written, comes back, and takes the decision along", async () => {
    const c = channel()
    c.save(mine)
    c.now.text = theirs
    c.press("dropped", { text: wrote(theirs) })
    await settle()
    expect(c.now.text).toBe(theirs)
    expect(c.judged).toEqual([])
    expect(takeReturnedEdit("kiwi", spec())).toEqual({ v: 1, base: wordsRaw(spec().text), text: mine })
    expect(takeReturnedEdit("kiwi", spec())).toBeNull()
  })

  test("somebody else's text after the press: neither the edit nor the decision goes out", async () => {
    const c = channel()
    c.save(mine)
    c.press("dropped")
    c.now.text = theirs
    await settle()
    expect(c.now.text).toBe(theirs)
    expect(c.judged).toEqual([])
    expect(takeReturnedEdit("kiwi", spec())?.text).toBe(mine)
  })

  test("undoing only the edit takes the decision along that was made on it", async () => {
    const c = channel()
    c.save(mine)
    c.press("dropped")
    undoSpecSave("kiwi", at(150))
    await settle()
    expect(c.judged).toEqual([])
  })

  test("an edit that couldn't be sent comes back, but not to a new spec for the same request", async () => {
    const c = channel()
    c.now.online = false
    c.save(mine)
    await settle()
    expect(takeReturnedEdit("kiwi", spec({ born: 400 }))).toBeNull()
    expect(takeReturnedEdit("kiwi", spec())?.text).toBe(mine)
  })

  test("an edit that isn't known to have arrived comes back only once it is known that it didn't", async () => {
    for (const arrived of [true, false]) {
      let tell: (arrived: boolean) => void = () => {}
      const known = new Promise<boolean>((done) => (tell = done))
      holdSpecSave("kiwi", spec(), mine, wordsRaw(spec().text), "Saved", async () => ({ kind: "unsure", known }))
      await settle()
      expect(takeReturnedEdit("kiwi", spec())).toBeNull()
      tell(arrived)
      await turns()
      expect(takeReturnedEdit("kiwi", spec())?.text).toBe(arrived ? undefined : mine)
    }
  })

  test("two edits that didn't arrive both come back", async () => {
    const c = channel()
    c.now.online = false
    c.save(mine)
    await settle()
    c.save(theirs)
    await settle()
    expect(takeReturnedEdit("kiwi", spec())?.text).toBe(mine)
    expect(takeReturnedEdit("kiwi", spec())?.text).toBe(theirs)
    expect(takeReturnedEdit("kiwi", spec())).toBeNull()
  })

  test("a second edit made on somebody else's text gives the first one back, which is still held", async () => {
    const c = channel()
    c.save(mine)
    c.now.text = theirs
    c.save(`${theirs}\n- [ ] Third`, theirs)
    await settle()
    expect(c.now.text).toBe(`${theirs}\n- [ ] Third`)
    expect(takeReturnedEdit("kiwi", spec())).toEqual({ v: 1, base: wordsRaw(spec().text), text: mine })
    expect(takeReturnedEdit("kiwi", spec())).toBeNull()
  })

  test("while an edit is on its way no other one is taken, and the page and a Cancel stay on it", async () => {
    for (const arrived of [true, false]) {
      const c = channel()
      let arrive: () => void = () => {}
      c.now.saving = new Promise((done) => (arrive = done))
      expect(c.save(mine)).toBe(true)
      await settle()
      expect(specSaveOnItsWay("kiwi", spec())).toBe(true)
      expect(c.save(theirs, mine)).toBe(false)
      c.press("dropped")
      await settle()
      c.now.online = arrived
      arrive()
      await turns()
      expect(c.now.text).toBe(arrived ? mine : wordsRaw(spec().text))
      expect(c.judged).toEqual(arrived ? ["dropped"] : [])
      expect(takeReturnedEdit("kiwi", spec())?.text).toBe(arrived ? undefined : mine)
      expect(specSaveOnItsWay("kiwi", spec())).toBe(false)
      resetSpecHoldsForTest()
    }
  })

  test("while it isn't known whether an edit arrived, a tick and a decision wait for that too", async () => {
    const said: string[] = []
    const quiet = onAnnounce((text) => said.push(text))
    for (const arrived of [true, false]) {
      said.length = 0
      let tell: (arrived: boolean) => void = () => {}
      const known = new Promise<boolean>((done) => (tell = done))
      const added = `${mine}\n- [ ] Third`
      const c = channel()
      holdSpecSave("kiwi", spec(), added, wordsRaw(spec().text), "Saved", async () => ({ kind: "unsure", known }))
      await settle()
      const ticked: string[] = []
      toggleSpecBox("kiwi", spec({ text: wrote(added) }), 2, true, "Done when", async (marks) => {
        ticked.push(applyMarks(c.now.text, marks))
        return landed
      })
      c.press("dropped")
      await settle()
      expect(ticked).toEqual([])
      expect(c.judged).toEqual([])
      expect(said).toEqual(Array(2).fill("The change before this one is still on its way. This one goes out after it."))
      if (arrived) c.now.text = added
      tell(arrived)
      await turns()
      expect(ticked).toEqual([arrived ? `${mine}\n- [x] Third` : c.now.text])
      expect(c.judged).toEqual(arrived ? ["dropped"] : [])
      resetSpecHoldsForTest()
    }
    quiet()
  })

  test("an edit of an edit that is still held goes over the text the channel has", async () => {
    const c = channel()
    c.save(mine)
    c.save(`${mine}\n- [ ] Third`, mine)
    await settle()
    expect(c.now.text).toBe(`${mine}\n- [ ] Third`)
  })

  test("a tick on a box that a slow save adds waits for that save, and a decision waits for both", async () => {
    const c = channel()
    let arrive: () => void = () => {}
    c.now.saving = new Promise((done) => (arrive = done))
    const added = `${mine}\n- [ ] Third`
    c.save(added)
    const seen: string[] = []
    toggleSpecBox("kiwi", spec({ text: wrote(added) }), 2, true, "Done when", async (marks) => {
      seen.push(c.now.text)
      c.now.text = applyMarks(c.now.text, marks)
      return landed
    })
    c.press("accepted")
    await settle()
    expect(seen).toEqual([])
    expect(c.judged).toEqual([])
    arrive()
    await turns()
    expect(seen).toEqual([added])
    expect(c.now.text).toBe(`${mine}\n- [x] Third`)
    expect(c.judged).toEqual(["accepted"])
  })

  test("an approval counts for the saved text the page shows, and doesn't go out if that didn't arrive", async () => {
    for (const arrived of [true, false]) {
      const c = channel()
      const approved: string[] = []
      const approveSpec = async (_code: string, read: SpecRead) => {
        approved.push(wordsRaw(read.text))
        return landed
      }
      c.save(mine)
      holdSpecAction({ kind: "approve", code: "kiwi", ...at(150), label: "Approved" }, approving({ approveSpec }, "kiwi", spec()))
      c.now.online = arrived
      await settle()
      expect(approved).toEqual(arrived ? [mine] : [])
      resetSpecHoldsForTest()
    }
  })

  test("what an approval depends on is fixed at the press: a save that fails before the wait is over takes it along", async () => {
    const approved: string[] = []
    const approveSpec = async (_code: string, read: SpecRead) => {
      approved.push(wordsRaw(read.text))
      return landed
    }
    holdSpecSave("kiwi", spec(), mine, wordsRaw(spec().text), "Saved", async () => unsent)
    const later = approving({ approveSpec }, "kiwi", spec())
    await settle()
    expect(takeReturnedEdit("kiwi", spec())?.text).toBe(mine)
    await later()
    expect(approved).toEqual([])
    await approving({ approveSpec }, "kiwi", spec())()
    expect(approved).toEqual([wordsRaw(spec().text)])
  })

  test("a new spec for the same request shows nothing that is held for the one before it", () => {
    holdSpecAction({ kind: "accept", code: "kiwi", ...at(150), label: "Accepted" }, () => {})
    expect(undoSpecAction("kiwi", { ask: 150, born: 400 })).toBeNull()
    expect(heldNow()).toHaveLength(1)
  })

  describe("the note of a send-back that didn't go out", () => {
    const back = (sent: Promise<boolean> | boolean) => judging({ judgeSpec: async () => ((await sent) ? landed : unsent) }, "kiwi", spec(), "back", "missing header row")

    test("comes back once, and stays kept until its spec asks for it", async () => {
      await back(true)()
      expect(takeRestoredBackNote("kiwi", spec())).toBeNull()
      await back(false)()
      expect(takeRestoredBackNote("kiwi", spec({ born: 400 }))).toBeNull()
      expect(takeRestoredBackNote("kiwi", spec())).toBe("missing header row")
      expect(takeRestoredBackNote("kiwi", spec())).toBeNull()
    })

    test("never comes back after a newer decision, held, sent or a cancel", async () => {
      for (const kind of ["accept", "cancel", "approve"] as const) {
        for (const over of [true, false]) {
          let fail: (sent: boolean) => void = () => {}
          const late = back(new Promise((done) => (fail = done)))()
          holdSpecAction({ kind, code: "kiwi", ...at(150), label: kind }, () => {})
          if (over) flushHeld()
          fail(false)
          await late
          expect(takeRestoredBackNote("kiwi", spec())).toBeNull()
          if (over) continue
          undoSpecAction("kiwi", at(150))
          expect(takeRestoredBackNote("kiwi", spec())).toBe("missing header row")
        }
      }
    })

    test("doesn't replace the note of a newer send-back", async () => {
      let fail: (sent: boolean) => void = () => {}
      const late = back(new Promise((done) => (fail = done)))()
      const newer = judging({ judgeSpec: async () => unsent }, "kiwi", spec(), "back", "and the footer")()
      fail(false)
      await Promise.all([late, newer])
      expect(takeRestoredBackNote("kiwi", spec())).toBe("and the footer")
    })
  })

  test("Undo all takes back only the batch it came from", () => {
    const ran: number[] = []
    holdSpecAction({ kind: "approve", code: "kiwi", ...at(120), label: "Approved" }, () => ran.push(120))
    holdSpecBatch([
      { meta: { kind: "approve", code: "kiwi", ...at(150), label: "Approved" }, commit: () => ran.push(150) },
      { meta: { kind: "accept", code: "kiwi", ...at(170), label: "Accepted" }, commit: () => ran.push(170) },
    ])
    expect(heldNow()).toHaveLength(3)
    expect(undoSpecBatch("kiwi", 2)).toBe(0)
    expect(heldNow()).toHaveLength(3)
    expect(undoSpecBatch("kiwi", 1)).toBe(2)
    expect(heldNow().map((h) => h.id)).toEqual(["spec:kiwi:120:121"])
    flushHeld()
    expect(ran).toEqual([120])
  })

  test("a held decision commits once when its time is up, and never twice", () => {
    jest.useFakeTimers()
    let committed = 0
    holdSpecAction({ kind: "approve", code: "kiwi", ...at(150), label: "Approved" }, () => committed++)
    jest.advanceTimersByTime(UNDO_HOLD_MS - 1)
    expect(committed).toBe(0)
    jest.advanceTimersByTime(1)
    expect(committed).toBe(1)
    expect(heldNow()).toHaveLength(0)
    jest.advanceTimersByTime(UNDO_HOLD_MS * 2)
    flushHeld()
    expect(committed).toBe(1)
    expect(undoSpecAction("kiwi", at(150))).toBeNull()
  })

  test("deciding the same spec again replaces the held decision instead of sending both", () => {
    jest.useFakeTimers()
    const ran: string[] = []
    holdSpecAction({ kind: "approve", code: "kiwi", ...at(150), label: "Approved" }, () => ran.push("approve"))
    holdSpecAction({ kind: "accept", code: "kiwi", ...at(150), label: "Accepted" }, () => ran.push("accept"))
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["accept"])
  })

  test("a held cancel commits on its timer and a held approve on the same spec does not undo it", () => {
    jest.useFakeTimers()
    const ran: string[] = []
    holdSpecAction({ kind: "cancel", code: "kiwi", ...at(150), label: "Cancelling" }, () => ran.push("cancel"))
    holdSpecAction({ kind: "approve", code: "kiwi", ...at(150), label: "Approved" }, () => ran.push("approve"))
    expect(heldNow()).toHaveLength(2)
    expect(undoSpecAction("kiwi", at(150))?.kind).toBe("cancel")
    expect(undoSpecAction("kiwi", at(150))?.kind).toBe("approve")
    holdSpecAction({ kind: "cancel", code: "kiwi", ...at(150), label: "Cancelling" }, () => ran.push("cancel"))
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["cancel"])
  })

  test("a held delete leaves the spec page only when the person is still on it", () => {
    jest.useFakeTimers()
    const ran: string[] = []
    let here = true
    holdSpecDelete(
      "kiwi",
      at(150),
      "Deleting",
      () => ran.push("delete 150"),
      () => here,
      () => ran.push("leave 150")
    )
    holdSpecDelete(
      "kiwi",
      at(170),
      "Deleting",
      () => ran.push("delete 170"),
      () => here,
      () => ran.push("leave 170")
    )
    jest.advanceTimersByTime(UNDO_HOLD_MS / 2)
    undoSpecAction("kiwi", at(170))
    here = false
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["delete 150"])

    here = true
    holdSpecDelete(
      "kiwi",
      at(150),
      "Deleting",
      () => ran.push("delete again"),
      () => here,
      () => ran.push("leave")
    )
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    expect(ran).toEqual(["delete 150", "delete again", "leave"])
  })

  test("Undo from outside (the palette) clears the held decision and gives back the send-back note", () => {
    holdSpecAction({ kind: "back", code: "kiwi", ...at(150), label: "Sending back", note: "missing header row" }, () => {})
    expect(undoHeld("spec:kiwi:150:151")?.label).toBe("Sending back")
    expect(undoSpecAction("kiwi", at(150))).toBeNull()
    expect(takeRestoredBackNote("kiwi", spec())).toBe("missing header row")
  })

  const ticking = (text: { now: string }) => {
    const writes: string[] = []
    const send = async (marks: readonly BoxMark[]) => {
      text.now = applyMarks(text.now, marks)
      writes.push(text.now)
      return landed
    }
    return { writes, tick: (s: Spec, box: number, on: boolean) => toggleSpecBox("kiwi", s, box, on, "Done when", send) }
  }
  const working = spec({ stage: "working" })
  const start = () => ({ now: wordsRaw(working.text) })

  test("Undo from outside drops held ticks, so the next tick starts from the spec", async () => {
    const { writes, tick } = ticking(start())
    tick(working, 0, true)
    expect(undoHeld("spec-boxes:kiwi:150:151")).not.toBeNull()
    tick(working, 1, true)
    await settle()
    expect(writes).toEqual(["# Export CSV\n\n## Done when\n- [ ] First\n- [x] Second"])
  })

  test("toggleSpecBox batches ticks into one write and cancels when toggled back", async () => {
    const { writes, tick } = ticking(start())
    expect(tick(working, 0, true)?.allDone).toBe(false)
    expect(heldNow()).toHaveLength(1)
    expect(tick(working, 1, true)?.allDone).toBe(true)
    expect(heldNow()).toHaveLength(1)
    await settle()
    expect(writes).toEqual(["# Export CSV\n\n## Done when\n- [x] First\n- [x] Second"])

    tick(working, 0, true)
    tick(working, 0, false)
    expect(heldNow()).toHaveLength(0)
  })

  test("of two boxes with the same words only the one that was pressed is ticked", async () => {
    const twins = spec({ text: wrote("- [ ] Tested\n- [ ] Tested") })
    const { writes, tick } = ticking({ now: wordsRaw(twins.text) })
    tick(twins, 1, true)
    await settle()
    expect(writes).toEqual(["- [ ] Tested\n- [x] Tested"])
  })

  test("a held tick commits on its timer onto the latest text, keeping edits made meanwhile", async () => {
    jest.useFakeTimers()
    const text = start()
    const { writes, tick } = ticking(text)
    tick(working, 0, true)
    text.now = text.now.replace("# Export CSV", "# Export CSV and TSV")
    jest.advanceTimersByTime(UNDO_HOLD_MS)
    await turns()
    expect(writes).toEqual(["# Export CSV and TSV\n\n## Done when\n- [x] First\n- [ ] Second"])
  })

  test("saving an edit sends held ticks first and keeps them in the saved text", async () => {
    const c = channel(working)
    const { writes, tick } = ticking({
      get now() {
        return c.now.text
      },
      set now(text) {
        c.now.text = text
      },
    })
    tick(working, 0, true)
    c.save(mine)
    await turns()
    expect(writes).toEqual(["# Export CSV\n\n## Done when\n- [x] First\n- [ ] Second"])
    await settle()
    expect(c.now.text).toBe(mine.replace("[ ] First", "[x] First"))
  })

  test("undoSpecSave cancels a held edit", async () => {
    const c = channel()
    c.save(mine)
    expect(heldNow()).toHaveLength(1)
    expect(undoSpecSave("kiwi", at(150))).toBe(true)
    expect(heldNow()).toHaveLength(0)
    await settle()
    expect(c.now.text).toBe(wordsRaw(spec().text))
  })

  test("requestNewSpec and consumeNewSpec signal the inline composer once", () => {
    expect(consumeNewSpec()).toBe(false)
    requestNewSpec()
    expect(consumeNewSpec()).toBe(true)
    expect(consumeNewSpec()).toBe(false)
  })
})
