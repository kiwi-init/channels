import { useEffect, useMemo } from "react"
import { memoryOf, type MemoryNote } from "@kiwi/core/memory.ts"
import { readSchedule, type Schedule, schedulesOf, scheduleText } from "@kiwi/core/schedules.ts"

import { store } from "~/live/value"
import type { Channel } from "~/model"
import type { ChannelTab } from "~/nav"
import { caughtUp, type Draft, drafts, keeper, unsaved } from "~/v2/kept-words"
import { NEW_ROLE, newRoles } from "~/v2/role-draft"
import { NEW_ROOM, newRooms, unsavedNewRoom, unsavedRooms } from "~/v2/room-drafts"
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

const open = store<{ code: string; facts: Channel["facts"] } | null>(null)
export const showing = open.set
const SEEN_MS = 5_000

export function scheduleNow(code: string, name: string): Schedule | null | undefined {
  const now = open.get()
  return now?.code === code && now.facts ? (schedulesIn(now.facts).find((s) => s.name === name) ?? null) : undefined
}

export function scheduleSeen(code: string, sent: Schedule, wait = SEEN_MS): Promise<boolean> {
  const text = scheduleText(readSchedule(sent.name, scheduleText(sent)) ?? sent)
  const there = () => {
    const now = scheduleNow(code, sent.name)
    return !!now && scheduleText(now) === text
  }
  return until(there, wait)
}

export function factNow(code: string, key: string): string | null | undefined {
  const now = open.get()
  return now?.code === code ? (now.facts?.find((f) => f.key === key)?.value ?? null) : undefined
}

export const factSeen = (code: string, key: string, text: string | null): Promise<boolean> => until(() => factNow(code, key) === text, SEEN_MS)

function until(there: () => boolean, wait: number): Promise<boolean> {
  if (there()) return Promise.resolve(true)
  return new Promise((done) => {
    const end = (seen: boolean) => {
      stop()
      clearTimeout(timer)
      done(seen)
    }
    const stop = open.subscribe(() => there() && end(true))
    const timer = setTimeout(() => end(false), wait)
  })
}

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

export function catchUpOn({ code, facts, goal, loading, behind }: Pick<Channel, "code" | "facts" | "goal" | "loading" | "behind">): void {
  if (loading) return showing(null)
  showing({ code, facts })
  if (behind) return
  if (drafts.in(code).size) catchUp(code, notesOf(facts), goal ?? "")
  if (scheduleDrafts.in(code).size) catchUpSchedules(code, schedulesIn(facts))
}

export function useCatchUp(channel: Channel | null): void {
  const { code, facts, goal, loading, behind } = channel ?? {}
  useEffect(() => {
    if (code !== undefined) catchUpOn({ code, facts, goal, loading, behind })
    return () => showing(null)
  }, [code, facts, goal, loading, behind])
}

export function useUnsavedSections(channel: Channel): ReadonlySet<ChannelTab> {
  const { code, facts, goal, rooms, youOwn, youTrusted } = channel
  const kept = drafts.useIn(code)
  const note = newNotes.useIn(code).get(NEW_NOTE)
  const schedules = scheduleDrafts.useIn(code)
  const role = newRoles.useIn(code).get(NEW_ROLE)
  const room = newRooms.useIn(code).get(NEW_ROOM)
  return useMemo(() => {
    const marks = new Set<ChannelTab>()
    if (youOwn && unsaved(kept.get(GOAL), goal ?? "")) marks.add("overview")
    if ((youOwn || youTrusted) && (note?.name.trim() || note?.text.trim() || (kept.size && unsavedNotes(kept, notesOf(facts)).length))) marks.add("memory")
    if ((youOwn || youTrusted) && schedules.size && unsavedSchedules(schedules, schedulesIn(facts)).length) marks.add("schedules")
    if ((youOwn || youTrusted) && role?.text.trim()) marks.add("routing")
    if ((youOwn || youTrusted) && (unsavedNewRoom(room) || unsavedRooms(kept, rooms).length)) marks.add("rooms")
    return marks
  }, [kept, note, schedules, role, room, facts, goal, rooms, youOwn, youTrusted])
}
