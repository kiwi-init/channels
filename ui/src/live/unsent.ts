import type { SendOptions } from "@kiwi/core/client.ts"

import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import { limitWords, refusal } from "~/live/refused"
import { isUpload, type BlockFiles, type SendExtras, type Where } from "~/model"
import { sameWhere } from "~/nav"

type Shelf = Pick<Storage, "getItem" | "setItem">

const SAVED = "kiwi:unsent"
const FRESH = 50 * 60_000
const RESEND_FIRST_MS = 2_000
const RESEND_MOST_MS = 60_000

let byRoom = new Map<string, Pending[]>()
let lastKey = 0
let shelf: Shelf | null = null
const resending = new Map<string, Promise<void>>()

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

const optional = (v: object, key: string, type: "number" | "string"): boolean => !(key in v) || typeof Reflect.get(v, key) === type

function isKept(v: unknown): v is Pending {
  if (typeof v !== "object" || v === null || !("key" in v) || !("where" in v) || !("text" in v) || !("at" in v)) return false
  if (typeof v.key !== "number" || typeof v.text !== "string" || typeof v.at !== "number" || !optional(v, "failed", "string") || !isWhere(v.where)) return false
  if (!("failed" in v) && !("id" in v)) return false
  if (!optional(v, "inThread", "number") || !optional(v, "replyTo", "number") || !optional(v, "id", "string") || !optional(v, "first", "number")) return false
  if ("images" in v && !(Array.isArray(v.images) && v.images.every(isUpload))) return false
  return !("block" in v) || (typeof v.block === "object" && v.block !== null && "th" in v.block && "id" in v.block && typeof v.block.th === "string" && typeof v.block.id === "string")
}

function read(on: Shelf | null): Map<string, Pending[]> {
  try {
    const got: unknown = JSON.parse(on?.getItem(SAVED) ?? "{}")
    if (typeof got !== "object" || got === null) return new Map()
    return new Map(
      Object.entries(got).flatMap(([room, v]: [string, unknown]): [string, Pending[]][] => {
        const list = Array.isArray(v) ? v.filter(isKept).map(cutShort) : []
        return list.length ? [[room, list]] : []
      })
    )
  } catch {
    // Storage can be off or hold junk: start with no failed messages.
    return new Map()
  }
}

const inFlight = (p: Pending): boolean => p.failed === undefined && p.seq === undefined && !!p.id && !p.images?.length

const keptIn = (list: readonly Pending[]): Pending[] => list.filter((p) => p.failed !== undefined || inFlight(p))

const cutShort = (p: Pending): Pending => (p.failed === undefined ? { ...p, resend: true } : p)

export const owedAgain = (p: Pending): boolean => p.failed !== undefined || !!p.resend

const saved = (strip: (p: Pending) => Pending): string =>
  JSON.stringify(
    Object.fromEntries(
      [...byRoom].flatMap(([room, list]) => {
        const kept = keptIn(list).map(strip)
        return kept.length ? [[room, kept]] : []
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

export const unsentIn = (room: string): Pending[] => byRoom.get(room) ?? []

export function changeUnsent(room: string, change: (list: Pending[]) => Pending[]): Pending[] {
  const before = keptIn(unsentIn(room))
  const next = change(unsentIn(room))
  if (next.length) byRoom.set(room, next)
  else byRoom.delete(room)
  const after = keptIn(next)
  if (before.length !== after.length || before.some((p, i) => p !== after[i])) keep()
  return next
}

export function capUnsent(list: Pending[], max: number): Pending[] {
  let spare = list.length - max
  return spare > 0 ? list.filter((p) => p.failed !== undefined || p.seq === undefined || spare-- <= 0) : list
}

export function landedOut(list: Pending[], landed: ReadonlySet<string>): Pending[] {
  const next = list.filter((p) => !owedAgain(p) || !p.id || !landed.has(p.id))
  return next.length === list.length ? list : next
}

export const unsentBlock = (list: readonly Pending[], key: number): string | null => list.find((p) => p.key === key)?.block?.id ?? null

export function ownMedia(media: BlockFiles | undefined): Pick<SendOptions, "imgs" | "files"> {
  return {
    ...(media?.imgs.length ? { imgs: media.imgs.map((i) => ({ name: i.name, mime: i.mime, ref: i.ref })) } : {}),
    ...(media?.files.length ? { files: media.files.map((f) => ({ name: f.name, mime: f.mime, size: f.size, pieces: [...f.pieces] })) } : {}),
  }
}

export const resendOf = (p: Pending): SendExtras => ({
  ...(p.inThread !== undefined ? { inThread: p.inThread } : {}),
  ...(p.side ? { side: true as const } : {}),
  ...(p.replyTo !== undefined ? { replyTo: p.replyTo } : {}),
  ...(p.images?.length ? { images: p.images } : {}),
  ...(p.block ? { block: p.block } : {}),
  ...(p.media ? { media: p.media } : {}),
  ...(p.id ? { id: p.id } : {}),
  ...(p.direct ? { direct: true as const } : {}),
  first: p.first ?? p.at,
})

export async function retryUnsent(list: readonly Pending[], key: number, drop: (key: number) => void, post: (where: Where, text: string, extras: SendExtras) => Promise<number>): Promise<number> {
  const p = list.find((x) => x.key === key)
  if (!p) throw new Error(t("live.channel.message.gone"))
  drop(key)
  return post(p.where, p.text, resendOf(p))
}

const fresh = (p: Pending, now: number): boolean => now - (p.first ?? p.at) < FRESH

const waitsCutShort = (p: Pending): boolean => !!p.resend && p.failed === undefined

export function lateFrom(list: readonly Pending[]): number | null {
  const starts = list.filter(waitsCutShort).map((p) => p.first ?? p.at)
  return starts.length ? Math.min(...starts) + FRESH : null
}

export const tooLate = (list: Pending[], now: number): Pending[] => list.map((p) => (waitsCutShort(p) && !fresh(p, now) ? { ...p, failed: t("chat.message.not.confirmed"), unsure: true } : p))

const dueAgain = (p: Pending, now: number): boolean => owedAgain(p) && !p.lostImages && !(p.failed !== undefined && limitWords(p.failed)) && fresh(p, now)

const beingResent = (p: Pending): boolean => p.first !== undefined && p.failed === undefined && p.seq === undefined

const wordsOnly = (p: Pick<Pending, "images" | "media">): boolean => !p.images?.length && !p.media

export const typedAgain = (list: readonly Pending[], now: number, where: Where, text: string, extras: SendExtras): Pending | undefined =>
  extras.id || !wordsOnly(extras)
    ? undefined
    : list.find(
        (p) =>
          (dueAgain(p, now) || (beingResent(p) && fresh(p, now))) &&
          wordsOnly(p) &&
          p.text === text &&
          sameWhere(p.where, where) &&
          p.inThread === extras.inThread &&
          p.replyTo === extras.replyTo &&
          !!p.side === !!extras.side
      )

type Route = "relay" | "lead"

const routeOf = (p: Pending): Route => (p.direct ? "lead" : "relay")

const resendPause = (tries: number): number => Math.min(RESEND_FIRST_MS * 2 ** (tries - 1), RESEND_MOST_MS)

export class Pace {
  private readonly own = new Map<string, { tries: number; due: number }>()
  private readonly failedAt = new Map<Route, number>()

  dueAt(p: Pending): number {
    const last = this.failedAt.get(routeOf(p))
    return last === undefined ? 0 : Math.max(last + RESEND_FIRST_MS, (p.id && this.own.get(p.id)?.due) || 0)
  }

  failed(p: Pending, now: number): void {
    this.failedAt.set(routeOf(p), now)
    if (!p.id) return
    const tries = (this.own.get(p.id)?.tries ?? 0) + 1
    this.own.set(p.id, { tries, due: now + resendPause(tries) })
  }

  landed(p: Pending): void {
    if (p.id) this.own.delete(p.id)
  }

  cameBack(route: Route, list: readonly Pending[]): void {
    this.failedAt.delete(route)
    for (const p of list) if (routeOf(p) === route) this.landed(p)
  }
}

export function nextResend(list: readonly Pending[], now: number, dueAt: (p: Pending) => number): number | null {
  const next = Math.min(...list.filter((p) => dueAgain(p, now)).map(dueAt))
  return Number.isFinite(next) ? Math.max(0, next - now) : null
}

export function resendDue(room: string, now: number, retry: (key: number) => Promise<number>, landed: ReadonlySet<string> = new Set(), dueAt: (p: Pending) => number = () => 0): Promise<void> {
  const under = resending.get(room)
  if (under) return under
  const pass = resendPass(room, now, retry, landed, dueAt).finally(() => resending.delete(room))
  resending.set(room, pass)
  return pass
}

async function resendPass(room: string, now: number, retry: (key: number) => Promise<number>, landed: ReadonlySet<string>, dueAt: (p: Pending) => number): Promise<void> {
  changeUnsent(room, (list) => landedOut(list, landed))
  const due = unsentIn(room).filter((p) => dueAgain(p, now) && dueAt(p) <= now)
  for (const { key } of due.sort((a, b) => dueAt(a) - dueAt(b))) {
    if (!unsentIn(room).some((p) => p.key === key && owedAgain(p))) continue
    try {
      await retry(key)
    } catch (err) {
      // A refusal went back to the composer, so the next one may still pass; anything else means the connection is down again and the rest wait for the next reconnect.
      if (refusal(err) === null) return
    }
  }
}
