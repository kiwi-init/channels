import { describe, expect, test } from "bun:test"
import { readWhen, type Schedule } from "@kiwi/core/schedules.ts"

import { draftFrom, type ScheduleDraft, scheduleMoved, settled, unsavedSchedule, whenOf } from "~/v2/schedule-drafts"

const schedule = (when: string, prompt: string, off?: true): Schedule => {
  const at = readWhen(when)
  if (!at) throw new Error(`not a time: ${when}`)
  return { name: "triage", when: at, prompt, ...(off ? { off } : {}) }
}
const nine = schedule("weekdays 09:00 tz=Asia/Tokyo", "sort the issues")
const later = schedule("weekdays 15:00 tz=Asia/Tokyo", "sort the issues")
const typed = (prompt: string, from = nine): ScheduleDraft => ({ ...draftFrom(from), prompt })

describe("a schedule's draft sends only what the person changed", () => {
  test("a new time from somebody else is taken over when only the task was edited", () => {
    const now = settled(typed("sort the issues and label them"), later)
    expect(now.prompt).toBe("sort the issues and label them")
    expect(whenOf(now.timing)).toEqual(later.when)
    expect(scheduleMoved(now, later)).toBeNull()
    expect(unsavedSchedule(now, later)).toBe(true)
  })

  test("the same field changed by both is said, and the time zone is kept", () => {
    const mine = typed("sort the issues and label them")
    const theirs = schedule("weekdays 09:00 tz=Asia/Tokyo", "close old issues")
    expect(scheduleMoved(mine, theirs)).toBe("changed")
    expect(settled(mine, theirs).prompt).toBe("sort the issues and label them")
    const early = { ...draftFrom(nine), timing: { ...draftFrom(nine).timing, time: "07:00" } }
    expect(scheduleMoved(early, later)).toBe("changed")
    expect(whenOf(settled(early, later).timing)).toMatchObject({ at: "07:00", tz: "Asia/Tokyo" })
  })

  test("paused or resumed meanwhile is taken over, never undone", () => {
    const paused = schedule("weekdays 09:00 tz=Asia/Tokyo", "sort the issues", true)
    const now = settled(typed("other words"), paused)
    expect(now.base?.off).toBe(true)
    expect(scheduleMoved(now, paused)).toBeNull()
  })

  test("a removed schedule keeps its words, its zone and its pause", () => {
    const paused = schedule("weekdays 09:00 tz=Asia/Tokyo", "sort the issues", true)
    const mine = typed("other words", paused)
    expect(scheduleMoved(mine, null)).toBe("gone")
    expect(unsavedSchedule(mine, null)).toBe(true)
    expect(mine.base?.off).toBe(true)
    expect(whenOf(mine.timing)?.tz).toBe("Asia/Tokyo")
    expect(unsavedSchedule(draftFrom(paused), null)).toBe(false)
  })
})

describe("a draft that equals what is saved is no draft", () => {
  test("a space at the end, and the same days picked one by one", () => {
    const space = typed("sort the issues ")
    expect(unsavedSchedule(space, nine)).toBe(false)
    expect(settled(space, nine)).toBe(space)
    const picked = { ...space, timing: { ...space.timing, repeat: "days" as const, days: ["fri" as const, "mon" as const, "tue" as const, "wed" as const, "thu" as const] } }
    expect(unsavedSchedule(picked, nine)).toBe(false)
    expect(unsavedSchedule({ ...picked, timing: { ...picked.timing, days: [] } }, nine)).toBe(true)
  })

  test("words somebody else saved are saved, and a later change does not bring them back", () => {
    const same = schedule("weekdays 09:00 tz=Asia/Tokyo", "label them")
    const met = settled(typed("label them"), same)
    expect(unsavedSchedule(met, same)).toBe(false)
    const third = schedule("weekdays 09:00 tz=Asia/Tokyo", "close them")
    expect(settled(met, third).prompt).toBe("close them")
    expect(unsavedSchedule(met, third)).toBe(false)
  })

  test("an untouched new form is no draft, a name alone is", () => {
    expect(unsavedSchedule(draftFrom(null), null)).toBe(false)
    expect(unsavedSchedule({ ...draftFrom(null), name: "triage" }, null)).toBe(true)
  })

  test("while its save is on its way nothing moves under it", () => {
    const sending: ScheduleDraft = { ...typed("label them"), saving: true }
    expect(settled(sending, later)).toBe(sending)
    expect(scheduleMoved(sending, null)).toBeNull()
  })
})
