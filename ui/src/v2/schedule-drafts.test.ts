import { describe, expect, test } from "bun:test"
import { readWhen, type Schedule, scheduleText } from "@kiwi/core/schedules.ts"

import { draftFrom, removeRenamed, type ScheduleDraft, scheduleMoved, settled, unsavedSchedule, whenOf } from "~/v2/schedule-drafts"
import { scheduleNow, scheduleSeen, showing } from "~/v2/unsaved-sections"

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

  test("while its save is on its way it is brought up to date, and nothing is asked", () => {
    const saving = {}
    const sending: ScheduleDraft = { ...typed("label them"), saving }
    const paused = schedule("weekdays 09:00 tz=Europe/London", "sort the issues", true)
    const now = settled(sending, paused)
    expect(now).toMatchObject({ prompt: "label them", base: { off: true } })
    expect(now.saving).toBe(saving)
    expect(whenOf(now.timing)?.tz).toBe("Europe/London")
    expect(scheduleMoved(now, null)).toBeNull()
  })

  test("weekends written out are the weekends", () => {
    const weekends = schedule("weekends 09:00 tz=UTC", "sort the issues")
    const now = settled(typed("label them", weekends), schedule("weekends 10:00 tz=UTC", "sort the issues"))
    expect(now.timing).toMatchObject({ repeat: "weekends", time: "10:00" })
    expect(unsavedSchedule(draftFrom(weekends), schedule("sat,sun 09:00 tz=UTC", "sort the issues"))).toBe(false)
  })
})

describe("the time zone is a part of its own", () => {
  const london = schedule("weekdays 09:00 tz=Europe/London", "sort the issues")
  const ten = { ...draftFrom(nine), timing: { ...draftFrom(nine).timing, time: "10:00" } }

  test("a zone somebody else set is taken over beside an edited time", () => {
    const now = settled(ten, london)
    expect(whenOf(now.timing)).toMatchObject({ at: "10:00", tz: "Europe/London" })
    expect(scheduleMoved(now, london)).toBeNull()
  })

  test("both changed the time: that is said, and their zone stays", () => {
    const theirs = schedule("weekdays 11:00 tz=Europe/London", "sort the issues")
    const now = settled(ten, theirs)
    expect(scheduleMoved(now, theirs)).toBe("changed")
    expect(whenOf(now.timing)).toMatchObject({ at: "10:00", tz: "Europe/London" })
  })
})

describe("after a new name the old schedule goes only when that is certain", () => {
  const end = async (now: Schedule | null | undefined, mine: boolean, works = true, seen = true) => {
    let asked = 0
    const how = await removeRenamed(nine, now, { mine, seen }, async () => (asked++, works))
    return { how, asked }
  }

  test("untouched: removed; a removal that fails is said", async () => {
    expect(await end(nine, true)).toEqual({ how: "removed", asked: 1 })
    expect(await end(nine, true, false)).toEqual({ how: "kept", asked: 1 })
  })

  test("changed, paused or not to be seen: kept", async () => {
    expect(await end(later, true)).toEqual({ how: "kept", asked: 0 })
    expect(await end({ ...nine, off: true }, true)).toEqual({ how: "kept", asked: 0 })
    expect(await end(undefined, true)).toEqual({ how: "kept", asked: 0 })
  })

  test("cancelled meanwhile: kept; signed out: nothing is said; removed by somebody: nothing to do", async () => {
    expect(await end(nine, false)).toEqual({ how: "kept", asked: 0 })
    expect(await end(undefined, false)).toEqual({ how: "nothing", asked: 0 })
    expect(await end(null, true)).toEqual({ how: "nothing", asked: 0 })
    expect(await end(null, false)).toEqual({ how: "nothing", asked: 0 })
  })

  test("the new one is not in the channel yet: kept", async () => {
    expect(await end(nine, true, true, false)).toEqual({ how: "kept", asked: 0 })
  })

  test("the old one is looked at only where the new one is there too, with all that came before it", async () => {
    const paused: Schedule = { ...nine, off: true }
    const sent: Schedule = { ...schedule("weekends 09:00 tz=UTC", "sort the issues"), name: "second" }
    const show = (...all: Schedule[]) => showing({ code: "kiwi", facts: all.map((s) => ({ key: `schedule.${s.name}`, value: scheduleText(s), by: "jow", at: 1 })) })
    show(nine)
    let seen: boolean | null = null
    const waiting = scheduleSeen("kiwi", sent).then((yes) => (seen = yes))
    show(paused)
    await Promise.resolve()
    expect(seen).toBeNull()
    show(paused, sent)
    expect(await waiting).toBe(true)
    expect(scheduleNow("kiwi", "triage")?.off).toBe(true)
    expect(await scheduleSeen("other", sent, 5)).toBe(false)
    showing(null)
    expect(await scheduleSeen("kiwi", sent, 5)).toBe(false)
  })
})
