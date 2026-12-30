import { change, everyIn, hasDatabase, oneIn } from "~/chat/kept-db"
import type { Pending } from "~/live/map"
import { isUpload, type Lent, type Upload, type Where } from "~/model"

export type Owner = string & { readonly owner: unique symbol }

export const ownerOf = (room: string, pk: string): Owner => `${room}\n${pk}` as Owner

export interface RecordShelf {
  all(): Promise<[string, unknown][]>
  put(owner: Owner, row: Pending, box?: Lent, signal?: AbortSignal, overMark?: boolean): Promise<void>
  drop(owner: Owner, id: string, box?: Lent): Promise<void>
  clear(isOver: (owner: string, at: number) => boolean): Promise<void>
}

export class GoneElsewhere extends Error {}

const MARK_MS = 7 * 24 * 60 * 60_000

const goneMark = (): { gone: number } => ({ gone: Date.now() })

export const isGoneMark = (v: unknown): v is { gone: number } => typeof v === "object" && v !== null && "gone" in v && typeof v.gone === "number"

export type TextShelf = Pick<Storage, "getItem" | "setItem">

export const keyOf = (owner: Owner, id: string): string => `${owner}\n${id}`

export function placeOf(key: string): { owner: Owner; id: string } | null {
  const [room, pk, id] = key.split("\n")
  return room && pk && id ? { owner: ownerOf(room, pk), id } : null
}

function takeFiles(files: IDBObjectStore, box: Lent): void {
  if (box.files === undefined) return
  const got = files.get(box.key)
  got.onsuccess = () => {
    const now: unknown = got.result
    if (typeof now === "object" && now !== null && "at" in now && now.at === box.files) files.delete(box.key)
  }
}

function dropWhere(store: IDBObjectStore, isGone: (key: string, value: unknown) => boolean, drop: (key: IDBValidKey) => void = (key) => void store.delete(key)): void {
  const keys = store.getAllKeys()
  const values = store.getAll()
  values.onsuccess = () => {
    for (const [i, key] of keys.result.entries()) {
      if (isGone(String(key), values.result[i])) drop(key)
    }
  }
}

export type KeptFiles = { files: Upload[]; at: number; owner?: string }

export const isKeptFiles = (v: unknown): v is KeptFiles =>
  typeof v === "object" &&
  v !== null &&
  "files" in v &&
  "at" in v &&
  typeof v.at === "number" &&
  optional(v, "owner", "string") &&
  Array.isArray(v.files) &&
  v.files.length > 0 &&
  v.files.every(isUpload)

export function withoutImages(row: Pending): object {
  const { lostImages, ...rest } = row
  return lostImages || row.images?.length ? { ...rest, images: null } : row
}

const isPictured = (row: unknown): row is { images: null } => typeof row === "object" && row !== null && "images" in row && row.images === null

export const openShelf = (): RecordShelf | null =>
  hasDatabase()
    ? {
        all: async () => {
          const isOld = (value: unknown): boolean => isGoneMark(value) && Date.now() - value.gone > MARK_MS
          await change(({ rows }) => dropWhere(rows, (_key, value) => isOld(value))).catch(() => {
            // The old marks stay a little longer: the next start tries again.
          })
          return Promise.all(
            (await everyIn("rows")).map(async ([key, row]): Promise<[string, unknown]> => {
              if (!isPictured(row)) return [key, row]
              return [key, { ...row, images: await oneIn("pictures", key).catch(() => null) }]
            })
          )
        },
        put: async (owner, row, box, signal, overMark) => {
          const key = keyOf(owner, row.id)
          const found = { mark: false }
          await change(({ rows, pictures, files }) => {
            const there = rows.get(key)
            there.onsuccess = () => {
              if (!overMark && isGoneMark(there.result)) {
                found.mark = true
                return
              }
              rows.put(withoutImages(row), key)
              if (row.images?.length) pictures.put(row.images, key)
              else if (!row.lostImages) pictures.delete(key)
              if (box) takeFiles(files, box)
            }
          }, signal)
          if (found.mark) throw new GoneElsewhere()
        },
        drop: (owner, id, box) =>
          change(({ rows, pictures, files }) => {
            rows.put(goneMark(), keyOf(owner, id))
            pictures.delete(keyOf(owner, id))
            if (box) takeFiles(files, box)
          }),
        clear: (isOver) =>
          change(({ rows, pictures, files }) => {
            const isRowOver = (key: string, value: unknown): boolean => {
              const place = placeOf(key)
              return !!place && !isGoneMark(value) && isOver(place.owner, rowIn(value)?.at ?? 0)
            }
            dropWhere(rows, isRowOver, (key) => {
              rows.put(goneMark(), key)
              pictures.delete(key)
            })
            dropWhere(files, (_key, value) => isKeptFiles(value) && isOver(value.owner ?? "", value.at))
          }),
      }
    : null

export class TextMap extends Map<string, unknown> {
  constructor(
    private readonly on: TextShelf | null,
    private readonly name: string
  ) {
    super()
    try {
      const got: unknown = JSON.parse(on?.getItem(name) ?? "{}")
      if (typeof got === "object" && got !== null) for (const [key, value] of Object.entries(got)) super.set(key, value)
    } catch {
      // Storage can be off or hold junk: start empty.
    }
  }

  save(): boolean {
    try {
      this.on?.setItem(this.name, JSON.stringify(Object.fromEntries(this)))
      return this.on !== null
    } catch {
      // Full or off: the caller hears that it isn't kept.
      return false
    }
  }
}

export function storage(): Storage | null {
  try {
    return localStorage
  } catch {
    // No local storage (tests, a locked-down page): what is unsent lasts until the window reloads.
    return null
  }
}

const isWhere = (v: unknown): v is Where => {
  if (typeof v !== "object" || v === null || !("kind" in v)) return false
  if (v.kind === "room") return "room" in v && typeof v.room === "string"
  if (v.kind === "dm") return "with" in v && typeof v.with === "string"
  return v.kind === "task" && "task" in v && typeof v.task === "number"
}

const isLent = (v: unknown): v is Lent => typeof v === "object" && v !== null && "key" in v && typeof v.key === "string" && optional(v, "files", "number")

const optional = (v: object, key: string, type: "number" | "string"): boolean => !(key in v) || typeof Reflect.get(v, key) === type

export type OldRow = Omit<Pending, "id"> & { id?: string }

export function isOldRow(v: unknown): v is OldRow {
  if (typeof v !== "object" || v === null || !("key" in v) || !("where" in v) || !("text" in v) || !("at" in v)) return false
  if (typeof v.key !== "number" || typeof v.text !== "string" || typeof v.at !== "number" || !optional(v, "failed", "string") || !isWhere(v.where)) return false
  if (!("failed" in v) && !("id" in v)) return false
  if (
    !optional(v, "inThread", "number") ||
    !optional(v, "replyTo", "number") ||
    !optional(v, "replyId", "string") ||
    !optional(v, "id", "string") ||
    ("box" in v && !isLent(v.box)) ||
    !optional(v, "first", "number")
  )
    return false
  if ("images" in v && !(Array.isArray(v.images) && v.images.every(isUpload))) return false
  return !("block" in v) || (typeof v.block === "object" && v.block !== null && "th" in v.block && "id" in v.block && typeof v.block.th === "string" && typeof v.block.id === "string")
}

export function rowIn(v: unknown): Pending | null {
  const row: unknown = typeof v === "object" && v !== null && "images" in v && !(Array.isArray(v.images) && v.images.every(isUpload)) ? { ...v, images: [], lostImages: true } : v
  return isOldRow(row) && row.id !== undefined ? { ...row, id: row.id } : null
}
