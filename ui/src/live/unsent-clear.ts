import { change } from "~/chat/kept-db"
import { EVERYONE } from "~/live/unsent-marks"
import { parsed, type Notes } from "~/live/unsent-notes"
import { isKeptFiles, isOldRow, OLDER_NOTES, placeOf, rowIn, type TextMap, type TextShelf } from "~/live/unsent-shelf"

type Asked = readonly (readonly [who: string, at: number])[]

function changeTogether(on: TextShelf | null, edit: (all: Map<string, unknown>) => void): void {
  try {
    const read = on?.getItem(OLDER_NOTES) ?? null
    const value = parsed(read)
    if (typeof value !== "object" || value === null) return
    const all = new Map<string, unknown>(Object.entries(value))
    const { size } = all
    edit(all)
    if ((all.size && all.size === size) || on?.getItem(OLDER_NOTES) !== read) return
    if (all.size) on?.setItem(OLDER_NOTES, JSON.stringify(Object.fromEntries(all)))
    else on?.removeItem(OLDER_NOTES)
  } catch {
    // Not readable now: what is in it stays there for the next start.
  }
}

export function takeOlderNotes(notes: Notes, on: TextShelf | null): void {
  notes.retire = (key) => changeTogether(on, (all) => void all.delete(key))
  changeTogether(on, (all) => {
    for (const [key, value] of all) {
      if (notes.has(key) || notes.keep(key, value)) all.delete(key)
      else notes.noteSaved(key)
    }
  })
}

export const clearRecords = (isOver: (owner: string, at: number) => boolean): Promise<void> =>
  change(({ rows, pictures, files }) => {
    const isRowOver = (key: string, value: unknown): boolean => {
      const place = placeOf(key)
      return !!place && isOver(place.owner, rowIn(value)?.at ?? 0)
    }
    dropWhere(rows, isRowOver, pictures)
    dropWhere(files, (_key, value) => isKeptFiles(value) && isOver(value.owner ?? "", value.at))
  })

function dropWhere(store: IDBObjectStore, isGone: (key: string, value: unknown) => boolean, alsoIn?: IDBObjectStore): void {
  const keys = store.getAllKeys()
  const values = store.getAll()
  values.onsuccess = () => {
    for (const [i, key] of keys.result.entries()) {
      if (!isGone(String(key), values.result[i])) continue
      store.delete(key)
      alsoIn?.delete(key)
    }
  }
}

export function clearTexts({ notes, old, text }: { notes: Notes; old: TextMap; text: TextShelf | null }, asked: Asked, isAsked: (owner: string, at: number) => boolean): boolean {
  const isGone = (key: string, value: unknown): boolean => {
    const place = placeOf(key)
    return !!place && isAsked(place.owner, rowIn(value)?.at ?? 0)
  }
  for (const [key, value] of [...notes.onDisk(), ...notes]) {
    if (!isGone(key, value)) continue
    notes.noteSaved(key)
    notes.delete(key)
  }
  changeTogether(text, (all) => {
    for (const [key, value] of all) if (isGone(key, value)) all.delete(key)
  })
  for (const [who, at] of asked)
    for (const room of who === EVERYONE ? [...old.keys()] : [who.split("\n")[0] ?? ""]) {
      const rows = old.get(room)
      const later = Array.isArray(rows) ? rows.filter((p) => isOldRow(p) && p.at > at) : []
      if (later.length) old.set(room, later)
      else old.delete(room)
    }
  return text === null || old.save()
}
