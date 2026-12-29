import type { SendOptions } from "@kiwi/core/client.ts"

import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import { limitWords, refusal } from "~/live/refused"
import { isUpload, type BlockFiles, type DmWay, type SendExtras, type Where } from "~/model"

type Shelf = Pick<Storage, "getItem" | "setItem">

const SAVED = "kiwi:unsent"
const FRESH = 50 * 60_000

const NONE: Pending[] = []

const watchers = new Set<() => void>()
let byRoom = new Map<string, Pending[]>()
let lastKey = 0
let shelf: Shelf | null = null
const resending = new Set<string>()

function storage(): Shelf | null {
  try {
    return localStorage
  } catch {
    // No local storage (tests, a locked-down page): failed messages last until the window reloads.
    return null
  }
}

const isWhere = (v: unknown): v is Where => {
  if (typeof v !== "object" || v === null || !("kind" in v)) return false
  if (v.kind === "room") return "room" in v && typeof v.room === "string"
  if (v.kind === "dm") return "with" in v && typeof v.with === "string"
  return v.kind === "task" && "task" in v && typeof v.task === "number"
}

const isWay = (v: unknown): boolean => typeof v === "object" && v !== null && "kind" in v && (v.kind === "open" || (v.kind === "room" && "room" in v && typeof v.room === "string"))

const optional = (v: object, key: string, type: "number" | "string"): boolean => !(key in v) || typeof Reflect.get(v, key) === type

function isFailed(v: unknown): v is Pending {
  if (typeof v !== "object" || v === null || !("key" in v) || !("where" in v) || !("text" in v) || !("at" in v) || !("failed" in v)) return false
  if (typeof v.key !== "number" || typeof v.text !== "string" || typeof v.at !== "number" || typeof v.failed !== "string" || !isWhere(v.where)) return false
  if (!optional(v, "inThread", "number") || !optional(v, "replyTo", "number") || !optional(v, "id", "string") || ("dm" in v && !isWay(v.dm)) || !optional(v, "first", "number")) return false
  if ("images" in v && !(Array.isArray(v.images) && v.images.every(isUpload))) return false
  return !("block" in v) || (typeof v.block === "object" && v.block !== null && "th" in v.block && "id" in v.block && typeof v.block.th === "string" && typeof v.block.id === "string")
}

function read(on: Shelf | null): Map<string, Pending[]> {
  try {
    const got: unknown = JSON.parse(on?.getItem(SAVED) ?? "{}")
    if (typeof got !== "object" || got === null) return new Map()
    return new Map(
      Object.entries(got).flatMap(([room, v]: [string, unknown]): [string, Pending[]][] => {
        const list = Array.isArray(v) ? v.filter(isFailed) : []
        return list.length ? [[room, list]] : []
      })
    )
  } catch {
    // Storage can be off or hold junk: start with no failed messages.
    return new Map()
  }
}

const failedIn = (list: readonly Pending[]): Pending[] => list.filter((p) => p.failed !== undefined)

const saved = (strip: (p: Pending) => Pending): string =>
  JSON.stringify(
    Object.fromEntries(
      [...byRoom].flatMap(([room, list]) => {
        const failed = failedIn(list).map(strip)
        return failed.length ? [[room, failed]] : []
      })
    )
  )

const withoutImages = (p: Pending): Pending => (p.images?.length ? { ...p, images: [], lostImages: true } : p)

function keep(): void {
  if (!shelf) return
  try {
    shelf.setItem(
      SAVED,
      saved((p) => p)
    )
  } catch {
    // Storage is full, most likely of images: keep the words, which matter most.
    try {
      shelf.setItem(SAVED, saved(withoutImages))
    } catch {
      // Storage is off or full even for words: failed messages last until the window reloads.
    }
  }
}

export function restoreUnsent(on: Shelf | null): void {
  shelf = on
  byRoom = read(on)
  lastKey = Math.max(lastKey, ...[...byRoom.values()].flat().map((p) => p.key))
}

restoreUnsent(storage())

export const nextUnsentKey = (): number => ++lastKey

export const newSendId = (): string => crypto.randomUUID().replaceAll("-", "")

export const unsentIn = (room: string): Pending[] => byRoom.get(room) ?? NONE

export function onUnsent(watch: () => void): () => void {
  watchers.add(watch)
  return () => void watchers.delete(watch)
}

export function changeUnsent(room: string, change: (list: Pending[]) => Pending[]): Pending[] {
  const had = unsentIn(room)
  const before = failedIn(had)
  const next = change(had)
  if (next.length) byRoom.set(room, next)
  else byRoom.delete(room)
  const after = failedIn(next)
  if (before.length !== after.length || before.some((p, i) => p !== after[i])) keep()
  if (next !== had) for (const watch of watchers) watch()
  return next
}

export function capUnsent(list: Pending[], max: number): Pending[] {
  let spare = list.length - max
  return spare > 0 ? list.filter((p) => p.failed !== undefined || p.seq === undefined || spare-- <= 0) : list
}

export function landedOut(list: Pending[], landed: ReadonlySet<string>): Pending[] {
  const next = list.filter((p) => p.failed === undefined || !p.id || !landed.has(p.id))
  return next.length === list.length ? list : next
}

const dropUnsent = (room: string, key: number): Pending[] => changeUnsent(room, (list) => list.filter((p) => p.key !== key))

function dropLine(room: string, p: Pending, takeOut: (block: string) => boolean): void {
  const rest = (list: Pending[]) => list.filter((x) => x.key !== p.key)
  const settled = !p.block || takeOut(p.block.id)
  if (!settled && p.gone) return
  changeUnsent(room, (list) => (settled ? rest(list) : [...rest(list), { ...p, failed: p.failed ?? "", held: true, gone: true }]))
}

export function settleGone(room: string, takeOut: (block: string) => boolean): void {
  for (const p of unsentIn(room).filter((x) => x.gone)) dropLine(room, p, takeOut)
}

export function unsentToDraft(room: string, key: number, giveBack: (block: string) => boolean, takeOut: (block: string) => boolean): void {
  const p = unsentIn(room).find((x) => x.key === key)
  if (p?.held) return dropLine(room, p, takeOut)
  if (p?.block && !giveBack(p.block.id)) changeUnsent(room, (list) => list.map((x) => (x.key === key ? { ...x, held: true as const } : x)))
  else dropUnsent(room, key)
}

export function ownMedia(media: BlockFiles | undefined): Pick<SendOptions, "imgs" | "files"> {
  return {
    ...(media?.imgs.length ? { imgs: media.imgs.map((i) => ({ name: i.name, mime: i.mime, ref: i.ref })) } : {}),
    ...(media?.files.length ? { files: media.files.map((f) => ({ name: f.name, mime: f.mime, size: f.size, pieces: [...f.pieces] })) } : {}),
  }
}

export const pendingOf = (key: number, where: Where, text: string, id: string, opts: SendExtras): Pending => ({
  key,
  where,
  text,
  at: Date.now(),
  id,
  ...(opts.first !== undefined ? { first: opts.first } : {}),
  ...(opts.inThread !== undefined ? { inThread: opts.inThread } : {}),
  ...(opts.side ? { side: true as const } : {}),
  ...(opts.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
  ...(opts.images?.length ? { images: opts.images } : {}),
  ...(opts.block ? { block: opts.block } : {}),
  ...(opts.media ? { media: opts.media } : {}),
  ...(opts.dm ? { dm: opts.dm } : {}),
})

export const resendOf = (p: Pending): SendExtras => ({
  ...(p.inThread !== undefined ? { inThread: p.inThread } : {}),
  ...(p.side ? { side: true as const } : {}),
  ...(p.replyTo !== undefined ? { replyTo: p.replyTo } : {}),
  ...(p.images?.length ? { images: p.images } : {}),
  ...(p.block ? { block: p.block } : {}),
  ...(p.media ? { media: p.media } : {}),
  ...(p.dm ? { dm: p.dm } : {}),
  ...(p.id ? { id: p.id } : {}),
  first: p.first ?? p.at,
  retry: true,
})

export async function retryUnsent(list: readonly Pending[], key: number, drop: (key: number) => void, post: (where: Where, text: string, extras: SendExtras) => Promise<number>): Promise<number> {
  const p = list.find((x) => x.key === key)
  if (!p) throw new Error(t("live.channel.message.gone"))
  drop(key)
  return post(p.where, p.text, resendOf(p))
}

export function takeBack(room: string, p: Pending, block: string, why: string, giveBack: (block: string) => boolean): void {
  if (!giveBack(block)) changeUnsent(room, (list) => [...list, { ...p, failed: why, held: true }])
}

export async function retryIn(room: string, key: number, post: (where: Where, text: string, extras: SendExtras) => Promise<number>, giveBack: (block: string) => boolean): Promise<number> {
  const list = unsentIn(room)
  const p = list.find((x) => x.key === key)
  let dm = p?.dm
  const onWay = (way: DmWay) => {
    dm = way
  }
  try {
    return await retryUnsent(
      list,
      key,
      (gone) => void dropUnsent(room, gone),
      (where, text, extras) => post(where, text, { ...extras, onWay })
    )
  } catch (err) {
    const why = refusal(err)
    if (p?.block && why !== null) takeBack(room, { ...p, ...(dm ? { dm } : {}) }, p.block.id, why, giveBack)
    throw err
  }
}

const dueAgain = (p: Pending, now: number): boolean => p.failed !== undefined && !p.held && !p.lostImages && !limitWords(p.failed) && now - (p.first ?? p.at) < FRESH

export async function resendDue(room: string, now: number, retry: (key: number) => Promise<number>, landed: ReadonlySet<string> = new Set()): Promise<void> {
  if (resending.has(room)) return
  resending.add(room)
  changeUnsent(room, (list) => landedOut(list, landed))
  try {
    for (const { key } of unsentIn(room).filter((p) => dueAgain(p, now))) {
      if (!unsentIn(room).some((p) => p.key === key && dueAgain(p, now))) continue
      try {
        await retry(key)
      } catch (err) {
        // A refusal went back to the composer, so the next one may still pass; anything else means the connection is down again and the rest wait for the next reconnect.
        if (refusal(err) === null) return
      }
    }
  } finally {
    resending.delete(room)
  }
}
