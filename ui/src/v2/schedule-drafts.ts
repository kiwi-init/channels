import { readWhen, scheduleText, type Day, type Schedule, type When } from "@kiwi/core/schedules.ts"

import { keeper } from "~/v2/kept-words"

export const DAY_ORDER: Day[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
const WEEKDAYS: Day[] = ["mon", "tue", "wed", "thu", "fri"]
export type Repeat = "daily" | "weekdays" | "weekends" | "days" | "hourly"

interface Timing {
  repeat: Repeat
  days: Day[]
  time: string
  minute: number
  tz: string
}

export interface ScheduleDraft {
  name: string
  prompt: string
  timing: Timing
  base: Schedule | null
  saving?: object
}

export const NEW_SCHEDULE = ""
export const scheduleDrafts = keeper<ScheduleDraft>()

export const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"

const inOrder = (days: readonly Day[]): string => DAY_ORDER.filter((d) => days.includes(d)).join(",")

export function repeatOf(w: When): Repeat {
  if (w.kind === "hourly") return "hourly"
  if (w.days.length === 7) return "daily"
  if (inOrder(w.days) === WEEKDAYS.join(",")) return "weekdays"
  if (inOrder(w.days) === "sat,sun") return "weekends"
  return "days"
}

const timingOf = (when: When): Timing => ({
  repeat: repeatOf(when),
  days: when.kind === "daily" ? when.days : [],
  time: when.kind === "daily" ? when.at : "09:00",
  minute: when.kind === "hourly" ? when.minute : 0,
  tz: when.tz,
})

const fresh = (): ScheduleDraft => ({ name: "", prompt: "", timing: { repeat: "weekdays", days: [], time: "09:00", minute: 0, tz: localZone() }, base: null })

export const draftFrom = (saved: Schedule | null): ScheduleDraft => (saved ? { name: saved.name, prompt: saved.prompt, timing: timingOf(saved.when), base: saved } : fresh())

export function whenOf({ repeat, days, time, minute, tz }: Timing): When | null {
  if (repeat === "hourly") return readWhen(`hourly :${String(minute).padStart(2, "0")} tz=${tz}`)
  const word = repeat === "days" ? inOrder(days) : repeat
  return word ? readWhen(`${word} ${time} tz=${tz}`) : null
}

const clock = (when: When): string => (when.kind === "hourly" ? `:${when.minute}` : `${inOrder(when.days)} ${when.at}`)
const timingClock = (timing: Timing): string => {
  const when = whenOf(timing)
  return when ? clock(when) : JSON.stringify(timing)
}
const sameTiming = (timing: Timing, when: When): boolean => timingClock(timing) === clock(when)
const sameWords = (a: string, b: string): boolean => a.trim() === b.trim()

export function settled(draft: ScheduleDraft, saved: Schedule | null): ScheduleDraft {
  const { base } = draft
  if (!base || !saved) return draft
  let { prompt } = draft
  let timing = { ...draft.timing, tz: saved.when.tz }
  const from: Schedule = { ...saved }
  if (!sameWords(base.prompt, saved.prompt)) {
    if (sameWords(prompt, base.prompt)) prompt = saved.prompt
    else if (!sameWords(prompt, saved.prompt)) from.prompt = base.prompt
  }
  if (clock(base.when) !== clock(saved.when)) {
    if (sameTiming(timing, base.when)) timing = timingOf(saved.when)
    else if (!sameTiming(timing, saved.when)) from.when = { ...base.when, tz: saved.when.tz }
  }
  const still = sameWords(from.prompt, base.prompt) && clock(from.when) === clock(base.when) && from.when.tz === base.when.tz && from.off === base.off
  return still ? draft : { ...draft, prompt, timing, base: from }
}

export function unsavedSchedule(draft: ScheduleDraft | undefined, saved: Schedule | null): boolean {
  if (!draft) return false
  const now = settled(draft, saved)
  const from = draftFrom(saved ?? now.base)
  return !sameWords(now.name, from.name) || !sameWords(now.prompt, from.prompt) || timingClock(now.timing) !== timingClock(from.timing)
}

export function scheduleMoved(draft: ScheduleDraft, saved: Schedule | null): "changed" | "gone" | null {
  const { base } = draft
  if (!base || draft.saving) return null
  if (!saved) return "gone"
  const from = settled(draft, saved).base ?? base
  return sameWords(from.prompt, saved.prompt) && clock(from.when) === clock(saved.when) ? null : "changed"
}

export interface Renaming {
  mine: boolean
  seen: boolean
}

export async function removeRenamed(was: Schedule, now: Schedule | null | undefined, { mine, seen }: Renaming, remove: () => Promise<boolean>): Promise<"removed" | "kept" | "nothing"> {
  if (mine && seen && now && scheduleText(now) === scheduleText(was)) return (await remove()) ? "removed" : "kept"
  return now || (mine && now === undefined) ? "kept" : "nothing"
}
