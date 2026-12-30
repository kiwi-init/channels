import { EVERYONE, Marks } from "~/live/unsent-marks"
import { isOldRow, openShelf, placeOf, rowIn, storage, TextMap, type Owner, type RecordShelf, type TextShelf } from "~/live/unsent-shelf"

interface Kept {
  shelf: RecordShelf | null
  text: TextShelf | null
  old: TextMap
  notes: TextMap
  exits: TextMap
  left: Map<string, number>
  marks: Marks
}

const open = (shelf: RecordShelf | null, text: TextShelf | null): Kept => {
  const exits = new TextMap(text, "kiwi:unsent:exits")
  const left = new Map([...exits].flatMap(([who, at]): [string, number][] => (typeof at === "number" ? [[who, at]] : [])))
  return { shelf, text, old: new TextMap(text, "kiwi:unsent"), notes: new TextMap(text, "kiwi:unsent:notes"), exits, left, marks: new Marks(text, shelf !== null) }
}

export let kept = open(openShelf(), storage())

export function reopen(shelf: RecordShelf | null, text: TextShelf | null): void {
  kept = open(shelf, text)
  exitsFinished = finishExits()
}

export const hasLeft = (owner: Owner, joined: number): boolean => joined <= (kept.left.get(owner) ?? -1)

export const isOver = (owner: string, at: number): boolean => at <= Math.max(kept.left.get(owner) ?? -1, kept.left.get(EVERYONE) ?? -1)

export const isClearing = (room: string): boolean => [...kept.exits.keys()].some((who) => who === EVERYONE || who.startsWith(`${room}\n`))

export function noteExit(owner?: Owner): { noted: boolean; undo: () => void } {
  const { exits, left, marks } = kept
  const who = owner ?? EVERYONE
  const was = left.get(who)
  const waiting = exits.get(who)
  const at = Math.max(Date.now(), was ?? 0)
  left.set(who, at)
  exits.set(who, at)
  const out = marks.leave(who, at)
  return {
    noted: exits.save() && out.noted,
    undo: () => {
      out.undo()
      if (was === undefined) left.delete(who)
      else left.set(who, was)
      if (waiting === undefined) exits.delete(who)
      else exits.set(who, waiting)
      exits.save()
    },
  }
}

export async function finishExits(): Promise<boolean> {
  const { shelf, text, old, notes, exits } = kept
  const asked = [...exits].flatMap(([who, at]): [string, number][] => (typeof at === "number" ? [[who, at]] : []))
  if (!asked.length) return true
  const over = [...notes].flatMap(([key, value]) => {
    const place = placeOf(key)
    return place && isOver(place.owner, rowIn(value)?.at ?? 0) ? [key] : []
  })
  try {
    await shelf?.clear(isOver)
  } catch {
    // The database refused: the exit note stays, and the next start tries again.
    return false
  }
  for (const key of over) notes.delete(key)
  for (const [who, at] of asked)
    for (const room of who === EVERYONE ? [...old.keys()] : [who.split("\n")[0] ?? ""]) {
      const rows = old.get(room)
      const later = Array.isArray(rows) ? rows.filter((p) => isOldRow(p) && p.at > at) : []
      if (later.length) old.set(room, later)
      else old.delete(room)
    }
  const cleared = text === null || (notes.save() && old.save())
  if (!cleared) return false
  for (const [who, at] of asked) if (exits.get(who) === at) exits.delete(who)
  exits.save()
  return true
}

export let exitsFinished = finishExits()
