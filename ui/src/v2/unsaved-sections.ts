import { useEffect, useMemo } from "react"
import { memoryOf, type MemoryNote } from "@kiwi/core/memory.ts"

import type { Channel } from "~/model"
import type { ChannelTab } from "~/nav"
import { caughtUp, type Draft, drafts, keeper, unsaved } from "~/v2/kept-words"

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
    if (code !== undefined && drafts.in(code).size) catchUp(code, notesOf(facts), goal)
  }, [code, facts, goal])
}

export function useUnsavedSections(channel: Channel): ReadonlySet<ChannelTab> {
  const { code, facts, goal, youOwn, youTrusted } = channel
  const kept = drafts.useIn(code)
  const note = newNotes.useIn(code).get(NEW_NOTE)
  return useMemo(() => {
    const marks = new Set<ChannelTab>()
    if (youOwn && unsaved(kept.get(GOAL), goal ?? "")) marks.add("overview")
    if ((youOwn || youTrusted) && (note?.name.trim() || note?.text.trim() || (kept.size && unsavedNotes(kept, notesOf(facts)).length))) marks.add("memory")
    return marks
  }, [kept, note, facts, goal, youOwn, youTrusted])
}
