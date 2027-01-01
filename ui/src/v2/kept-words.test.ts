import { beforeEach, describe, expect, test } from "bun:test"

import { type Go, navigate, startNav } from "~/nav"
import { caughtUp, closesSheet, type Draft, drafts, forgetKeptWords, keeper, movedOn, saveDraft, saveDrafts, typedOver, unsaved, wordsIn } from "~/v2/kept-words"
import { catchUpOn } from "~/v2/unsaved-sections"

const forms = keeper<{ name: string }>()

beforeEach(() => forgetKeptWords())

describe("typed words are kept until they are saved or dropped", () => {
  test("each kind of field gets back what was typed in it, in its own channel", () => {
    drafts.keep("garden", "goal", { text: "ship on Friday", base: "" })
    forms.keep("garden", "new", { name: "nightly" })
    expect(drafts.get("garden", "goal")?.text).toBe("ship on Friday")
    expect(forms.get("garden", "new")).toEqual({ name: "nightly" })
    expect(drafts.get("attic", "goal")).toBeUndefined()
    drafts.drop("garden", "goal")
    expect(drafts.get("garden", "goal")).toBeUndefined()
  })

  test("a channel that is gone takes its words along, another one keeps its own", () => {
    for (const code of ["garden", "attic"]) forms.keep(code, "new", { name: code })
    forgetKeptWords("garden")
    expect(forms.get("garden", "new")).toBeUndefined()
    expect(forms.get("attic", "new")).toEqual({ name: "attic" })
  })

  test("a person who signs out leaves no words behind, in any channel or field", () => {
    for (const code of ["garden", "attic", ""]) forms.keep(code, "new", { name: code })
    drafts.keep("garden", "goal", { text: "mine", base: "" })
    forgetKeptWords()
    expect(["garden", "attic", ""].map((code) => forms.get(code, "new"))).toEqual([undefined, undefined, undefined])
    expect(drafts.get("garden", "goal")).toBeUndefined()
  })
})

describe("a draft knows what it was based on", () => {
  test("words that equal what is saved are no draft, a space at the end or not", () => {
    expect(typedOver(undefined, "tag v2", "tag v2")).toBeUndefined()
    const space = typedOver(undefined, "tag v2", "tag v2 ")
    expect(space).toEqual({ text: "tag v2 ", base: "tag v2" })
    expect(unsaved(space, "tag v2")).toBeUndefined()
    expect(wordsIn(space, "tag v2")).toBe("tag v2 ")
    expect(typedOver(space, "tag v2", "tag v2 now")).toEqual({ text: "tag v2 now", base: "tag v2" })
  })

  test("somebody else's change or deletion is told apart from no change", () => {
    const mine: Draft = { text: "tag v2 now", base: "tag v2" }
    expect(movedOn(mine, "tag v2")).toBeNull()
    expect(movedOn(mine, "tag v3")).toBe("changed")
    expect(movedOn(mine, undefined)).toBe("gone")
    expect(unsaved(mine, undefined)).toBe(mine)
    expect(typedOver(mine, "tag v3", "tag v2 later")).toEqual({ text: "tag v2 later", base: "tag v2" })
  })

  test("a field the person did not change shows the new text, and the next edit starts from it", () => {
    const untouched: Draft = { text: "tag v2 ", base: "tag v2" }
    expect(unsaved(untouched, "tag v3")).toBeUndefined()
    expect(wordsIn(untouched, "tag v3")).toBe("tag v3")
    expect(typedOver(untouched, "tag v3", "tag v3 now")).toEqual({ text: "tag v3 now", base: "tag v3" })
  })
})

describe("words go only when the save has succeeded", () => {
  const mine: Draft = { text: "tag v2 now ", base: "tag v2" }

  test("a refused save keeps them, a saved one lets them go", async () => {
    drafts.keep("garden", "note:release", mine)
    expect(await saveDraft("garden", "note:release", mine, async () => false)).toBe(false)
    const kept = drafts.get("garden", "note:release")
    expect(unsaved(kept, "tag v2")?.text).toBe("tag v2 now ")
    const sent: string[] = []
    expect(await saveDraft("garden", "note:release", mine, async (text) => sent.push(text) > 0)).toBe(true)
    expect(sent).toEqual(["tag v2 now"])
    expect(drafts.get("garden", "note:release")).toBeUndefined()
  })

  test("two fields saved at once: both stay when it is refused, and only what was saved goes", async () => {
    const title: Draft = { text: "Tag twice", base: "Tag" }
    const both = new Map([
      ["task/1/title", title],
      ["task/1/detail", mine],
    ])
    expect(await saveDrafts("garden", both, async () => false)).toBe(false)
    expect([drafts.get("garden", "task/1/title"), drafts.get("garden", "task/1/detail")]).toEqual([title, mine])
    const since: Draft = { text: "typed since", base: "tag v2" }
    await saveDrafts("garden", both, async () => {
      drafts.keep("garden", "task/1/detail", since)
      return true
    })
    expect([drafts.get("garden", "task/1/title"), drafts.get("garden", "task/1/detail")]).toEqual([undefined, since])
    drafts.drop("garden", "task/1/detail")
  })

  test("while a save is on its way the words are locked, and a refusal unlocks them", async () => {
    drafts.keep("garden", "note:release", mine)
    await saveDraft("garden", "note:release", mine, async (text) => {
      const now = drafts.get("garden", "note:release")
      expect(now?.saving).toBe(true)
      expect(now && movedOn(now, text)).toBeNull()
      expect(now && caughtUp(now, text)).toBe(now)
      return false
    })
    const refused = drafts.get("garden", "note:release")
    expect(refused).toEqual(mine)
    expect(refused && movedOn(refused, "tag v2 now")).toBe("changed")
  })

  test("the answer to a save is ignored after a Cancel, whatever was typed since", async () => {
    for (const ok of [true, false]) {
      drafts.keep("garden", "note:release", mine)
      const newer: Draft = { text: "tag v2 now", base: "tag v2" }
      const mineSaved = await saveDraft("garden", "note:release", mine, async () => {
        drafts.drop("garden", "note:release")
        drafts.keep("garden", "note:release", newer)
        return ok
      })
      expect(mineSaved).toBe(false)
      expect(drafts.get("garden", "note:release")).toBe(newer)
    }
    drafts.keep("garden", "note:release", mine)
    const cancelled = await saveDraft("garden", "note:release", mine, async () => {
      drafts.drop("garden", "note:release")
      return true
    })
    expect(cancelled).toBe(false)
  })

  test("a draft the saved text caught up with starts from it, so a later change does not bring it back", () => {
    const met = caughtUp(mine, "tag v2 now")
    expect(met).toEqual({ text: "tag v2 now ", base: "tag v2 now" })
    expect(unsaved(met, "tag v3")).toBeUndefined()
    expect(caughtUp(mine, "tag v3")).toBe(mine)
    expect(caughtUp(mine, undefined)).toBe(mine)
  })

  test("cleared instructions stay cleared while the channel is still loading", () => {
    const cleared: Draft = { text: "", base: "ship v2" }
    drafts.keep("garden", "goal", cleared)
    catchUpOn({ code: "garden", loading: true })
    expect(unsaved(drafts.get("garden", "goal"), "ship v2")).toBe(cleared)
    catchUpOn({ code: "garden", goal: "ship v2" })
    expect(unsaved(drafts.get("garden", "goal"), "ship v2")).toBe(cleared)
    catchUpOn({ code: "garden" })
    expect(drafts.get("garden", "goal")).toEqual({ text: "", base: "" })
    forgetKeptWords()
  })

  test("cleared instructions stay cleared while part of the history is still missing", () => {
    const cleared: Draft = { text: "", base: "ship v2" }
    drafts.keep("garden", "goal", cleared)
    catchUpOn({ code: "garden", behind: true })
    expect(drafts.get("garden", "goal")).toBe(cleared)
    catchUpOn({ code: "garden", goal: "ship v2" })
    expect(unsaved(drafts.get("garden", "goal"), "ship v2")).toBe(cleared)
    forgetKeptWords()
  })

  test("a save that ends after the person signed out brings nothing back", async () => {
    drafts.keep("garden", "goal", mine)
    await saveDraft("garden", "goal", mine, async () => {
      forgetKeptWords()
      return true
    })
    expect(drafts.get("garden", "goal")).toBeUndefined()
  })
})

describe("a field is left only when its sheet closes", () => {
  const sheet = navigate(startNav("garden"), { to: "modal", modal: { kind: "channel" } })
  const closes = (go: Go) => closesSheet(sheet, navigate(sheet, go))

  test("closing, another channel and the settings close it", () => {
    expect(closes({ to: "modal", modal: null })).toBe(true)
    expect(closes({ to: "channel", code: "attic" })).toBe(true)
    expect(closes({ to: "settings" })).toBe(true)
    expect(closes({ to: "invite", code: "x" })).toBe(true)
  })

  test("the address the app corrects by itself leaves the sheet and its field alone", () => {
    const go: Go = { to: "where", where: { kind: "room", room: "design" }, replace: true }
    expect(closes(go)).toBe(false)
    expect(navigate(sheet, go).modal).toEqual({ kind: "channel" })
    expect(closes({ ...go, replace: undefined })).toBe(true)
  })

  test("with nothing open there is nothing to leave", () => {
    const nav = startNav("garden")
    expect(closesSheet(nav, navigate(nav, { to: "channel", code: "attic" }))).toBe(false)
  })
})
