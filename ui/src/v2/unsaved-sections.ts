import { useEffect, useMemo } from "react"
import { memoryOf, type MemoryNote } from "@kiwi/core/memory.ts"
import { type Schedule, schedulesOf } from "@kiwi/core/schedules.ts"

import type { Channel } from "~/model"
import type { ChannelTab } from "~/nav"
import { caughtUp, type Draft, drafts, keeper, unsaved } from "~/v2/kept-words"
import { type ScheduleDraft, scheduleDrafts, settled, unsavedSchedule } from "~/v2/schedule-drafts"

export interface NewNote {
  name: string
  text: string
  saving?: true
}

export const GOAL = "goal"
export const NEW_NOTE = "note"
const NOTE = "note:"

export const newNotes = keeper<NewNote>()
export const noteField = (topic: string): string => `${NOTE}${topic}`

export const notesOf = (facts: Channel["facts"]): readonly MemoryNote[] => memoryOf(new Map((facts ?? []).map((f) => [f.key, { value: f.value, by: f.by, ts: f.at }])))

export function unsavedNotes(kept: ReadonlyMap<string, Draft>, notes: readonly MemoryNote[]): string[] {
  const saved = new Map(notes.map((n) => [n.topic, n.text]))
  return [...kept].flatMap(([field, draft]) => {
    if (!field.startsWith(NOTE)) return []
    const topic = field.slice(NOTE.length)
    return unsaved(draft, saved.get(topic)) ? [topic] : []
  })
}

const schedulesIn = (facts: Channel["facts"]): Schedule[] => schedulesOf(new Map((facts ?? []).map((f) => [f.key, { value: f.value }])))

export const unsavedSchedules = (kept: ReadonlyMap<string, ScheduleDraft>, schedules: readonly Schedule[]): string[] =>
  [...kept].flatMap(([name, draft]) => (unsavedSchedule(draft, schedules.find((s) => s.name === name) ?? null) ? [name] : []))

let open: { code: string; facts: Channel["facts"] } | null = null

export const scheduleNow = (code: string, name: string): Schedule | null | undefined => (open?.code === code && open.facts ? (schedulesIn(open.facts).find((s) => s.name === name) ?? null) : undefined)

function catchUpSchedules(code: string, schedules: readonly Schedule[]): void {
  for (const [name, draft] of scheduleDrafts.in(code)) {
    const next = settled(draft, schedules.find((s) => s.name === name) ?? null)
    if (next !== draft) scheduleDrafts.keep(code, name, next)
  }
}

function catchUp(code: string, notes: readonly MemoryNote[], goal: string): void {
  const saved = new Map([[GOAL, goal], ...notes.map((n): [string, string] => [noteField(n.topic), n.text])])
  for (const [field, draft] of drafts.in(code)) {
    const next = caughtUp(draft, saved.get(field))
    if (next !== draft) drafts.keep(code, field, next)
  }
}

export function useCatchUp(channel: Channel | null): void {
  const code = channel?.code
  const facts = channel?.facts
  const goal = channel?.goal ?? ""
  useEffect(() => {
    open = code === undefined ? null : { code, facts }
    if (code !== undefined && drafts.in(code).size) catchUp(code, notesOf(facts), goal)
    if (code !== undefined && scheduleDrafts.in(code).size) catchUpSchedules(code, schedulesIn(facts))
    return () => void (open = null)
  }, [code, facts, goal])
}

export function useUnsavedSections(channel: Channel): ReadonlySet<ChannelTab> {
  const { code, facts, goal, youOwn, youTrusted } = channel
  const kept = drafts.useIn(code)
  const note = newNotes.useIn(code).get(NEW_NOTE)
  const schedules = scheduleDrafts.useIn(code)
  return useMemo(() => {
    const marks = new Set<ChannelTab>()
    if (youOwn && unsaved(kept.get(GOAL), goal ?? "")) marks.add("overview")
    if ((youOwn || youTrusted) && (note?.name.trim() || note?.text.trim() || (kept.size && unsavedNotes(kept, notesOf(facts)).length))) marks.add("memory")
    if ((youOwn || youTrusted) && schedules.size && unsavedSchedules(schedules, schedulesIn(facts)).length) marks.add("schedules")
    return marks
  }, [kept, note, schedules, facts, goal, youOwn, youTrusted])
}
