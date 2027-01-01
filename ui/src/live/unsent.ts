import { forgetSeen } from "@kiwi/app/threads.ts"
import { forgetUnopened } from "@kiwi/channel/unopened.ts"
import { forgetNews } from "@kiwi/channel/news.ts"
import { readerLeaving } from "@kiwi/channel/reader.ts"
import { whenForgotten, whenOut, type StoredMember } from "@kiwi/channel/store.ts"
import type { SendOptions } from "@kiwi/core/client.ts"
import { pictureSizeOf } from "@kiwi/core/picture-size.ts"

import { boxesOf, takeUnkept } from "~/chat/box-key"
import { attached, drafts, forgetDrafts, wordsBack, type Loan } from "~/chat/drafts"
import { dropOlder, takeNotice, takeOlder } from "~/chat/older"
import { forgetStashes, stashText } from "~/chat/stash"
import { t } from "~/i18n/i18n"
import type { Pending } from "~/live/map"
import { announce } from "~/kit/toasts"
import { forgetAsides } from "~/live/asides-from"
import { limitWords, notTheirs, refusal } from "~/live/refused"
import { exitsFinished, finishExits, holdExit, isClearing, isOver, kept, noteExit, reopen } from "~/live/unsent-exit"
import { keyOf, OLDER_NOTES, ownerOf, placeOf, rowIn, waitsForUpdate, withoutImages, type Owner, type RecordShelf, type TextShelf } from "~/live/unsent-shelf"
import type { BlockFiles, SendExtras, Where } from "~/model"
import { sameWhere } from "~/nav"

const SAVE_WAIT_MS = 3_000
const FRESH = 50 * 60_000
const RESEND_FIRST_MS = 2_000
const RESEND_MOST_MS = 60_000

const NONE: Pending[] = []

let byOwner = new Map<Owner, Pending[]>()
let boxed: { owner: Owner; row: Pending }[] = []
let stored = new Set<string>()
let inNote = new Set<string>()
let heldBack = new Set<string>()
let loans = new Map<string, Loan>()
let atBox = new Set<string>()
let toldUnmarked = false
let writes = new Map<string, Promise<boolean>>()
let busy = new Map<string, Promise<boolean>>()
let loaded: Promise<void> = Promise.resolve()
let lastKey = 0
const watchers = new Set<() => void>()
const resending = new Map<Owner, Promise<void>>()

const recorded = (list: readonly Pending[]): Pending[] => list.filter((p) => p.seq === undefined)

const fromDisk = (p: Pending, isOpen: boolean): Pending => {
  if (p.failed !== undefined) return p
  if (p.lostImages) return { ...p, failed: t("chat.message.attachments.lost") }
  return p.byHand || !isOpen ? { ...p, failed: t("chat.message.not.sent") } : { ...p, resend: true }
}

export const owedAgain = (p: Pending): boolean => p.failed !== undefined || !!p.resend

function dropNote(key: string): void {
  inNote.delete(key)
  loans.get(key)?.gone()
  loans.delete(key)
  kept.notes.delete(key)
}

async function takeNotes(): Promise<void> {
  const { notes, text } = kept
  try {
    if (!text?.getItem(OLDER_NOTES)) return
    const { takeOlderNotes } = await import("~/live/unsent-clear")
    takeOlderNotes(notes, text)
  } catch {
    // Not readable now, or the part that reads them didn't load: they stay for the next start.
  }
}

async function wordsForUpdated(values: readonly unknown[]): Promise<(row: Pending) => Pending> {
  const same = (row: Pending): Pending => row
  if (!values.some(waitsForUpdate)) return same
  try {
    const { whyWaits } = await import("~/live/dm-room")
    return (row) => (row.where.kind === "dm" ? { ...row, failed: whyWaits("soon", row.where.with) } : row)
  } catch {
    // The part with the sentence didn't load: the line keeps its older one until it is tried again.
    return same
  }
}

async function load(): Promise<void> {
  const { shelf, notes, marks } = kept
  await exitsFinished
  await takeNotes()
  const rows = shelf ? await shelf.all().catch(() => null) : []
  const updated = await wordsForUpdated([...notes].map(([, value]) => value).concat((rows ?? []).map(([, value]) => value)))
  if (shelf !== kept.shelf || notes !== kept.notes) return
  const all = new Map([...notes].map(([key, value]) => [key, { value, isStored: false }]))
  for (const [key, value] of rows ?? []) all.set(key, { value, isStored: true })
  const found = [...all].flatMap(([key, { value, isStored }]) => {
    const place = placeOf(key)
    const read = rowIn(value)
    const row = read && waitsForUpdate(value) ? updated(read) : read
    if (!place || !row || isOver(place.owner, row.at)) return []
    if (row.over !== undefined) marks.goesOver(row.id, row.over)
    const standing = marks.of(place.owner, row)
    if (standing === "gone") {
      dropNote(key)
      if (isStored)
        void shelf?.tidy(place.owner, row).catch(() => {
          // The mark still counts: the next start tries again.
        })
    }
    return standing === "gone" ? [] : [{ key, owner: place.owner, row, isStored, isOpen: standing === "open" }]
  })
  for (const { key, owner, row, isStored, isOpen } of found.sort((a, b) => b.row.at - a.row.at)) {
    if (isStored) {
      stored.add(key)
      dropNote(key)
    } else if (row.lostImages && row.box) {
      if (rows) boxed.push({ owner, row })
      continue
    }
    const here = unsentIn(owner)
    if (!here.some((p) => p.id === row.id)) byOwner.set(owner, [{ ...fromDisk(row, isOpen), key: nextUnsentKey() }, ...here])
  }
  tell()
  for (const { owner, row } of found) if (row.lostImages) void onlyByHand(owner, row.id)
}

async function onlyByHand(owner: Owner, id: string): Promise<void> {
  const p = unsentIn(owner).find((x) => x.id === id)
  if (!p?.lostImages || p.byHand) return
  write(owner, { ...p, byHand: true }, true)
  if (await writes.get(keyOf(owner, id))) changeUnsent(owner, (list) => list.map((x) => (x.id === id ? { ...x, byHand: true } : x)))
}

function start(): Promise<void> {
  byOwner = new Map()
  boxed = []
  stored = new Set()
  inNote = new Set()
  heldBack = new Set()
  loans = new Map()
  atBox = new Set()
  toldUnmarked = false
  writes = new Map()
  busy = new Map()
  loaded = load()
  return loaded
}

export function restoreUnsent(on: RecordShelf | null, text: TextShelf | null = null): Promise<void> {
  reopen(on, text)
  return start()
}

void start()
export const olderTaken = takeOlder()
function forgetBoxes({ code, identity }: Pick<StoredMember, "code" | "identity">): void {
  const mine = boxesOf(code, identity.pk)
  void forgetDrafts(mine)
  forgetStashes(mine)
  dropOlder(mine)
}

whenOut(forgetBoxes)
whenForgotten((member) => {
  forgetBoxes(member)
  const { pk } = member.identity
  const reader = readerLeaving(member.access.roomId, pk)
  forgetNews(reader)
  forgetSeen(reader)
  forgetUnopened(reader)
  forgetAsides(reader)
  return forgetUnsent(ownerOf(member.access.roomId, pk))
})

function tell(): void {
  for (const on of watchers) on()
}

export function watchUnsent(on: () => void): () => void {
  watchers.add(on)
  return () => void watchers.delete(on)
}

export const nextUnsentKey = (): number => ++lastKey

export const newSendId = (): string => crypto.randomUUID().replaceAll("-", "")

export const unsentIn = (owner: Owner): Pending[] => byOwner.get(owner) ?? NONE

export const holds = (owner: Owner, id: string): boolean => unsentIn(owner).some((p) => p.id === id)

function note(key: string, row: Pending, isNew: boolean): boolean {
  const { shelf, notes } = kept
  const noted = notes.keep(key, shelf ? withoutImages(row) : row)
  if (noted && (!shelf || (!row.images?.length && !row.lostImages))) inNote.add(key)
  else inNote.delete(key)
  if (!noted && isNew && row.box) loans.set(key, drafts.lend(row.box.key))
  return noted
}

const isOnDisk = (key: string): boolean => stored.has(key) || busy.has(key) || kept.notes.isSaved(key)

function write(owner: Owner, change: Pending, keep: boolean, isNew = false, signal?: AbortSignal): void {
  const { shelf, marks } = kept
  const row = marks.stamped(change)
  const key = keyOf(owner, row.id)
  const isHeld = (): boolean => {
    if (!isOver(owner, row.at)) return false
    heldBack.add(key)
    return true
  }
  const isStopped = (): boolean => {
    const standing = marks.of(owner, row)
    if (standing === "gone") letGo(owner, row.id)
    return standing === "gone" || standing === "leaving"
  }
  if (keep && (isHeld() || isStopped())) return
  if (!keep && isOnDisk(key) && !marks.mark(row.id)) tellUnmarked()
  if (!keep) atBox.delete(key)
  else if (atBox.has(key)) return
  if (keep && !stored.has(key)) note(key, row, isNew)
  const act = async (): Promise<boolean> => {
    if (!shelf) {
      if (!keep) dropNote(key)
      return !keep || inNote.has(key)
    }
    const box = stored.has(key) ? undefined : row.box
    if (box) await attached.settled()
    if (signal?.aborted || (keep && (isHeld() || isStopped()))) return false
    if (!keep && !stored.has(key)) dropNote(key)
    if (keep) {
      await shelf.put(owner, row, box, signal)
      stored.add(key)
    } else {
      await shelf.drop(owner, row.id, box)
      stored.delete(key)
    }
    dropNote(key)
    return true
  }
  const done = (writes.get(key) ?? Promise.resolve()).then(act).catch(() => false)
  writes.set(key, done)
  busy.set(key, done)
  void done.then((went) => {
    if (busy.get(key) === done) busy.delete(key)
    if (went && writes.get(key) === done) writes.delete(key)
  })
}

function tellUnmarked(): void {
  if (toldUnmarked) return
  toldUnmarked = true
  announce(t("live.unsent.not.marked"), "error")
}

export function stoppedBy(owner: Owner, id: string, byItself = false): string | null {
  const row = unsentIn(owner).find((p) => p.id === id)
  const standing = row ? kept.marks.of(owner, row) : "gone"
  if (standing === "gone") {
    letGo(owner, id)
    return t("live.channel.message.gone")
  }
  if (standing === "open" || (standing === "unknown" && !byItself)) return null
  const why = t("chat.message.not.sent")
  changeUnsent(owner, (list) => list.map((p) => (p.id === id ? { ...p, failed: why } : p)))
  return why
}

function letGo(owner: Owner, id: string): void {
  const key = keyOf(owner, id)
  stored.delete(key)
  dropNote(key)
  const left = unsentIn(owner).filter((p) => p.id !== id)
  if (left.length) byOwner.set(owner, left)
  else byOwner.delete(owner)
  tell()
}

async function inTime<T>(done: Promise<T>, otherwise: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((end) => {
    timer = setTimeout(() => end(otherwise), SAVE_WAIT_MS)
  })
  const went = await Promise.race([done, late])
  clearTimeout(timer)
  return went
}

export async function onRecord(owner: Owner, id: string): Promise<boolean> {
  const key = keyOf(owner, id)
  return (await inTime(writes.get(key) ?? Promise.resolve(true), false)) || inNote.has(key)
}

export function changeUnsent(owner: Owner, change: (list: Pending[]) => Pending[], signal?: AbortSignal): Pending[] {
  const now = unsentIn(owner)
  const next = change(now)
  if (next === now) return now
  if (next.length) byOwner.set(owner, next)
  else byOwner.delete(owner)
  const before = new Map(recorded(now).map((p) => [p.id, p]))
  for (const p of recorded(next)) {
    if (before.get(p.id) !== p) write(owner, p, true, !before.has(p.id), signal)
    before.delete(p.id)
  }
  for (const p of before.values()) write(owner, p, false)
  tell()
  return next
}

export function owedLater(member: Pick<StoredMember, "access" | "identity">, id: string): void {
  changeUnsent(ownerOf(member.access.roomId, member.identity.pk), (list) => list.map((p) => (p.id === id ? { ...p, resend: true } : p)))
}

export type Placing = "saved" | "unsaved" | "no"

export async function onlyAgainByHand(owner: Owner, id: string, why: string): Promise<boolean> {
  const line = unsentIn(owner).find((p) => p.id === id)
  const key = keyOf(owner, id)
  const isWritten = busy.has(key) || !writes.has(key)
  if (!line?.byHand || line.failed !== why || !isWritten) {
    const markFirst = !!line?.lostImages && !line.byHand
    changeUnsent(owner, (list) => list.map((p) => (p.id === id ? { ...p, failed: why, ...(markFirst ? {} : { byHand: true }) } : p)))
    if (markFirst) void onlyByHand(owner, id)
  }
  return (await onRecord(owner, id)) || !isOnDisk(key)
}

export async function returnUnsent(owner: Owner, id: string, why: string, place?: () => void, first?: () => Promise<Placing>): Promise<"returned" | "gone" | "kept"> {
  const marked = await onlyAgainByHand(owner, id, why)
  if (!holds(owner, id)) return "gone"
  const key = keyOf(owner, id)
  const standing = stoppedBy(owner, id)
  if (!holds(owner, id)) return "gone"
  if (standing !== null || !marked) return "kept"
  const placing = first
    ? await inTime(
        first().catch((): Placing => "no"),
        "no"
      )
    : "saved"
  if (!holds(owner, id)) return "gone"
  if (placing === "no" || (placing === "unsaved" && isOnDisk(key))) return "kept"
  if (isOnDisk(key) && !kept.marks.mark(id)) return "kept"
  place?.()
  changeUnsent(owner, (list) => list.filter((p) => p.id !== id))
  return "returned"
}

export async function withoutLost(owner: Owner, id: string): Promise<boolean> {
  const was = unsentIn(owner).find((p) => p.id === id)
  if (!was?.lostImages) return !!was
  if (!was.byHand) return false
  const words: Pending = { ...was }
  delete words.lostImages
  delete words.images
  delete words.failed
  const off = new AbortController()
  const swap = (row: Pending, signal?: AbortSignal) => changeUnsent(owner, (list) => list.map((p) => (p.id === id ? row : p)), signal)
  swap(words, off.signal)
  const key = keyOf(owner, id)
  const timer = setTimeout(() => off.abort(), SAVE_WAIT_MS)
  const went = await (writes.get(key) ?? Promise.resolve(true))
  clearTimeout(timer)
  if (went || inNote.has(key)) return holds(owner, id)
  swap(was)
  return false
}

export async function onlyHere(owner: Owner, id: string): Promise<boolean> {
  const key = keyOf(owner, id)
  await busy.get(key)
  return holds(owner, id) && !stored.has(key) && !inNote.has(key) && !atBox.has(key)
}

export function moveToBox(owner: Owner, id: string): boolean {
  const key = keyOf(owner, id)
  if (atBox.has(key) || stored.has(key) || busy.has(key) || !holds(owner, id)) return false
  atBox.add(key)
  dropNote(key)
  return true
}

export const outOfBox = (owner: Owner, id: string): void => void atBox.delete(keyOf(owner, id))

export function leaveUnsent(): () => void {
  const undo = holdExit()
  return () => {
    undo()
    const waited = heldBack
    heldBack = new Set()
    for (const [one, list] of byOwner) for (const p of recorded(list)) if (waited.has(keyOf(one, p.id))) write(one, p, true)
  }
}

export async function forgetUnsent(owner?: Owner): Promise<void> {
  const leaving = noteExit(owner) ? null : inTime(finishExits(), false)
  if (owner === undefined) {
    byOwner.clear()
    void forgetDrafts()
    forgetStashes()
    dropOlder(() => true)
  } else byOwner.delete(owner)
  boxed = boxed.filter((x) => !isOver(x.owner, x.row.at))
  for (const [key, loan] of loans) if (owner === undefined || key.startsWith(`${owner}\n`)) loan.gone()
  drafts.flush()
  tell()
  if (leaving && !(await leaving)) announce(t("live.unsent.may.stay"), "error")
  void finishExits()
}

export function settleLeaving(isSignedOut: boolean): void {
  const { marks } = kept
  if (!isSignedOut) marks.stayed()
  else if (marks.wasLeaving()) void forgetUnsent()
}

function tellUnkept(): void {
  if (takeUnkept()) announce(t("live.unsent.older.not.saved"), "error")
  const notice = takeNotice()
  if (notice) announce(notice)
}

export async function openUnsent(member: Pick<StoredMember, "access" | "identity" | "at">): Promise<void> {
  const room = member.access.roomId
  const owner = ownerOf(room, member.identity.pk)
  await loaded
  tellUnkept()
  void Promise.all([attached.settled(), olderTaken]).then(tellUnkept)
  const mine = boxed.filter((x) => x.owner === owner)
  boxed = boxed.filter((x) => x.owner !== owner)
  for (const { row } of mine) {
    if (row.box && row.text) wordsBack(row.box.key, row.text, stashText)
    dropNote(keyOf(owner, row.id))
  }
  const left = kept.old.get(room)
  if (!Array.isArray(left) || !left.length || isClearing(room)) return
  try {
    const { takeOldRows } = await import("~/live/unsent-older")
    await takeOldRows(room, owner, member.at, left)
  } catch {
    // The part that reads them didn't load: they stay for the next start.
  }
}

export const rowOf = (where: Where, text: string, id: string, key: number, opts: SendExtras): Pending => ({
  key,
  where,
  text,
  at: Date.now(),
  id,
  ...(opts.first !== undefined ? { first: opts.first } : {}),
  ...(opts.inThread !== undefined ? { inThread: opts.inThread } : {}),
  ...(opts.side ? { side: true as const } : {}),
  ...(opts.replyTo !== undefined ? { replyTo: opts.replyTo } : {}),
  ...(opts.replyId !== undefined ? { replyId: opts.replyId } : {}),
  ...(opts.replyFrom !== undefined ? { replyFrom: opts.replyFrom } : {}),
  ...(opts.images?.length ? { images: opts.images } : {}),
  ...(opts.block ? { block: opts.block } : {}),
  ...(opts.media ? { media: opts.media } : {}),
  ...(opts.box !== undefined ? { box: opts.box } : {}),
  ...(opts.aim ? { aim: opts.aim } : {}),
  ...(opts.dmRoom !== undefined ? { dmRoom: opts.dmRoom } : {}),
})

export const withRow = (list: Pending[], row: Pending): Pending[] => (list.some((p) => p.id === row.id) ? list.map((p) => (p.id === row.id ? row : p)) : [...list, row])

export function capUnsent(list: Pending[], max: number): Pending[] {
  let spare = list.length - max
  return spare > 0 ? list.filter((p) => p.failed !== undefined || p.seq === undefined || spare-- <= 0) : list
}

export function landedOut(list: Pending[], landed: ReadonlySet<string>): Pending[] {
  const next = list.filter((p) => !owedAgain(p) || !landed.has(p.id))
  return next.length === list.length ? list : next
}

export function ownMedia(media: BlockFiles | undefined): Pick<SendOptions, "imgs" | "files"> {
  return {
    ...(media?.imgs.length ? { imgs: media.imgs.map((i) => ({ name: i.name, mime: i.mime, ref: i.ref, ...pictureSizeOf(i) })) } : {}),
    ...(media?.files.length ? { files: media.files.map((f) => ({ name: f.name, mime: f.mime, size: f.size, pieces: [...f.pieces] })) } : {}),
  }
}

export const resendOf = (p: Pending): SendExtras => ({
  ...(p.inThread !== undefined ? { inThread: p.inThread } : {}),
  ...(p.side ? { side: true as const } : {}),
  ...(p.replyTo !== undefined ? { replyTo: p.replyTo } : {}),
  ...(p.replyId !== undefined ? { replyId: p.replyId } : {}),
  ...(p.replyFrom !== undefined ? { replyFrom: p.replyFrom } : {}),
  ...(p.images?.length ? { images: p.images } : {}),
  ...(p.block ? { block: p.block } : {}),
  ...(p.media ? { media: p.media } : {}),
  ...(p.box !== undefined ? { box: p.box } : {}),
  ...(p.aim ? { aim: p.aim } : {}),
  ...(p.dmRoom !== undefined ? { dmRoom: p.dmRoom } : {}),
  id: p.id,
  ...(p.direct ? { direct: true as const } : {}),
  first: p.first ?? p.at,
})

export async function retryUnsent(list: readonly Pending[], key: number, post: (where: Where, text: string, extras: SendExtras) => Promise<number>, byItself = false): Promise<number> {
  const p = list.find((x) => x.key === key)
  if (!p || !owedAgain(p)) throw new Error(t("live.channel.message.gone"))
  return post(p.where, p.text, { ...resendOf(p), ...(byItself ? { byItself: true as const } : {}) })
}

const fresh = (p: Pending, now: number): boolean => now - (p.first ?? p.at) < FRESH

const waitsCutShort = (p: Pending): boolean => !!p.resend && p.failed === undefined

export function lateFrom(list: readonly Pending[]): number | null {
  const starts = list.filter(waitsCutShort).map((p) => p.first ?? p.at)
  return starts.length ? Math.min(...starts) + FRESH : null
}

export const tooLate = (list: Pending[], now: number): Pending[] => list.map((p) => (waitsCutShort(p) && !fresh(p, now) ? { ...p, failed: t("chat.message.not.confirmed"), unsure: true } : p))

const dueAgain = (p: Pending, now: number): boolean => owedAgain(p) && !p.lostImages && !p.byHand && !notTheirs(p) && !(p.failed !== undefined && limitWords(p.failed)) && fresh(p, now)

const beingResent = (p: Pending): boolean => p.first !== undefined && p.failed === undefined && p.seq === undefined

const wordsOnly = (p: Pick<Pending, "images" | "media">): boolean => !p.images?.length && !p.media

export const typedAgain = (list: readonly Pending[], now: number, where: Where, text: string, extras: SendExtras): Pending | undefined =>
  extras.id || !wordsOnly(extras)
    ? undefined
    : list.find(
        (p) =>
          (dueAgain(p, now) || (beingResent(p) && fresh(p, now))) &&
          wordsOnly(p) &&
          p.replyId === undefined &&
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
    return last === undefined ? 0 : Math.max(last + RESEND_FIRST_MS, this.own.get(p.id)?.due ?? 0)
  }

  failed(p: Pending, now: number): void {
    this.failedAt.set(routeOf(p), now)
    const tries = (this.own.get(p.id)?.tries ?? 0) + 1
    this.own.set(p.id, { tries, due: now + resendPause(tries) })
  }

  landed(p: Pending): void {
    this.own.delete(p.id)
  }

  cameBack(route: Route, list: readonly Pending[]): void {
    this.failedAt.delete(route)
    for (const p of list) if (routeOf(p) === route) this.landed(p)
  }
}

const canTell = (owner: Owner, p: Pending): boolean => kept.marks.of(owner, p) !== "unknown"

export function nextResend(owner: Owner, now: number, dueAt: (p: Pending) => number): number | null {
  const next = Math.min(
    ...unsentIn(owner)
      .filter((p) => dueAgain(p, now) && canTell(owner, p))
      .map(dueAt)
  )
  return Number.isFinite(next) ? Math.max(0, next - now) : null
}

export function resendDue(owner: Owner, now: number, retry: (key: number) => Promise<number>, landed: ReadonlySet<string> = new Set(), dueAt: (p: Pending) => number = () => 0): Promise<void> {
  const under = resending.get(owner)
  if (under) return under
  const pass = resendPass(owner, now, retry, landed, dueAt).finally(() => resending.delete(owner))
  resending.set(owner, pass)
  return pass
}

async function resendPass(owner: Owner, now: number, retry: (key: number) => Promise<number>, landed: ReadonlySet<string>, dueAt: (p: Pending) => number): Promise<void> {
  changeUnsent(owner, (list) => landedOut(list, landed))
  const due = unsentIn(owner).filter((p) => dueAgain(p, now) && dueAt(p) <= now && canTell(owner, p))
  for (const { key, replyId } of due.sort((a, b) => dueAt(a) - dueAt(b))) {
    if (!unsentIn(owner).some((p) => p.key === key && dueAgain(p, now))) continue
    if (replyId !== undefined) {
      void retry(key).catch(() => {
        // It says so on its own row, and its next try has its own time.
      })
      continue
    }
    try {
      await retry(key)
    } catch (err) {
      // A refusal went back to the composer, so the next one may still pass; anything else means the connection is down again and the rest wait for the next reconnect.
      if (refusal(err) === null && unsentIn(owner).some((p) => p.key === key)) return
    }
  }
}
