import { useSyncExternalStore } from "react"

import { loadMember } from "@kiwi/channel/store.ts"
import { MAX_BODY_LENGTH } from "@kiwi/core/protocol.ts"
import { boxOf, isOpenBox, noteUnkept, ownKey } from "~/chat/box-key"
import { change, everyIn, hasDatabase } from "~/chat/kept-db"
import { noteSaved } from "~/chat/older"
import type { Quoting, Target } from "~/chat/reply"
import { t } from "~/i18n/i18n"
import { exitsFinished } from "~/live/unsent-exit"
import { entriesUnder, isKeptFiles, ownerOf, storage, takeFiles, type KeptFiles, type TextShelf } from "~/live/unsent-shelf"
import { answerOf, dropReturned, forgetReturnedOnDisk, hasFiles, keepReturned, returnedOnDisk, sameness } from "~/chat/returned"
import type { Lent, SendExtras, Upload, Where } from "~/model"
import { keysHint } from "~/kit/keys"

export const composerKey = (code: string, where: Where, inThread?: number): string => `${boxOf(code)}${JSON.stringify(where)}:${inThread ?? ""}`

export const DRAFT = "kiwi:draft:"
const WRITE_MS = 500
const KEEP_DRAFTS = 50
const KEEP_CHARS = 1_000_000
const KEEP_FILES = 20

type Entry = { key: string; text: string; at: number }

function entryIn(key: string, saved: string): Entry {
  try {
    const got: unknown = JSON.parse(saved)
    if (typeof got === "object" && got !== null && "text" in got && "at" in got && typeof got.text === "string" && typeof got.at === "number") return { key, text: got.text, at: got.at }
  } catch {
    // Junk in storage is no draft, and the first to go.
  }
  return { key, text: "", at: 0 }
}

export type Loan = { back: () => boolean; gone: () => void }

class Kept extends Map<string, string> {
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly lent = new Set<{ key: string; text: string }>()
  private readonly waiting = new Set<string>()
  private readonly touched = new Set<string>()
  private readonly seen = new Map<string, string | null>()

  constructor(
    private readonly on: TextShelf | null,
    private readonly waitMs: number
  ) {
    super()
    this.showSaved()
  }

  override set(key: string, text: string): this {
    const emptied = !text.trim() && !!super.get(key)?.trim()
    super.set(key, text)
    this.changed(key)
    if (emptied) this.flush()
    return this
  }

  override delete(key: string): boolean {
    const had = super.delete(key)
    if (had) this.changed(key)
    return had
  }

  lend(key: string): Loan {
    const loan = { key, text: this.get(key) ?? "" }
    this.lent.add(loan)
    this.set(key, "")
    const end = (): boolean => {
      const had = this.lent.delete(loan)
      if (had) this.changed(key)
      return had
    }
    return { back: end, gone: () => void end() }
  }

  forget(mine: (key: string) => boolean): void {
    for (const key of [...this.keys()].filter(mine)) super.delete(key)
    for (const loan of [...this.lent].filter(({ key }) => mine(key))) this.lent.delete(loan)
    for (const key of [...this.waiting].filter(mine)) this.waiting.delete(key)
    for (const { key } of this.onDisk()) if (mine(key)) this.save(key, "", 0)
  }

  flush = (): void => {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    if (this.waiting.size) this.write()
  }

  isSaved(key: string): boolean {
    this.flush()
    return this.on !== null && !this.waiting.has(key) && (this.onDisk().find((saved) => saved.key === key)?.text ?? "") === this.withLent(key)
  }

  hasDisk(): boolean {
    return this.on !== null
  }

  isOtherOnDisk(key: string): boolean {
    const saved = this.savedNow(key)
    return saved !== undefined && saved !== (this.seen.get(key) ?? null)
  }

  savedAt(key: string): number {
    return this.onDisk().find((one) => one.key === key)?.at ?? 0
  }

  copy(from: string, to: string): boolean {
    this.flush()
    const text = this.get(from) ?? ""
    const at = Math.max(Date.now(), ...this.onDisk().map((saved) => saved.at + 1))
    if (this.on && !this.save(to, text, at)) return false
    super.set(to, text)
    this.touched.add(to)
    this.waiting.delete(to)
    return true
  }

  showAgain(key: string): void {
    const saved = this.savedNow(key)
    if (saved === undefined || this.waiting.has(key)) return
    this.seen.set(key, saved)
    super.set(key, saved === null ? "" : entryIn(key, saved).text)
  }

  isFree(key: string): boolean {
    this.flush()
    return !this.get(key)?.trim() && !this.onDisk().some((saved) => saved.key === key && saved.text.trim())
  }

  isTouched(key: string): boolean {
    return this.touched.has(key)
  }

  takeIn(key: string, text: string, at: number): boolean {
    const isSaved = this.save(key, text, at)
    if (isSaved) super.set(key, text)
    return isSaved
  }

  showSaved(): void {
    for (const { key, text } of this.onDisk()) {
      if (!text || this.has(key) || this.touched.has(key)) continue
      super.set(key, text)
      this.seen.set(key, this.savedNow(key) ?? null)
    }
  }

  private savedNow(key: string): string | null | undefined {
    try {
      return this.on?.getItem(DRAFT + key)
    } catch {
      // Not readable now: nothing says that another window changed it.
      return undefined
    }
  }

  private changed(key: string): void {
    this.touched.add(key)
    if (!this.on) return
    this.waiting.delete(key)
    this.waiting.add(key)
    this.timer ??= setTimeout(this.flush, this.waitMs)
  }

  private withLent(key: string): string {
    const lent = [...this.lent].filter((loan) => loan.key === key).map((loan) => loan.text)
    return [...lent, this.get(key) ?? ""].filter((words) => words.trim()).join("\n\n")
  }

  private write(): void {
    const newest = Math.max(Date.now(), ...this.onDisk().map((saved) => saved.at + 1))
    const all = [...this.waiting].map((key, i): Entry => ({ key, text: this.withLent(key), at: newest + i }))
    const saved = all.sort((a, b) => Number(!!a.text) - Number(!!b.text)).filter(({ key, text, at }) => this.save(key, text, at))
    for (const { key } of saved) this.waiting.delete(key)
    if (saved.some(({ text }) => text)) this.dropOldest(new Set(saved.map(({ key }) => key)))
  }

  private save(key: string, text: string, at: number): boolean {
    if (!this.on || (text && (text.length > KEEP_CHARS || !isOpenBox(key)))) return false
    const saved = text.trim() ? JSON.stringify({ text, at }) : null
    try {
      if (saved === null) this.on.removeItem(DRAFT + key)
      else this.on.setItem(DRAFT + key, saved)
      if (this.on.getItem(DRAFT + key) !== saved) return false
      this.seen.set(key, saved)
      noteSaved(DRAFT + key)
      return true
    } catch {
      // Storage full or off: the draft still lives in memory, and is written again with the next change.
      return false
    }
  }

  private dropOldest(justSaved: ReadonlySet<string>): void {
    let count = 0
    let room = KEEP_CHARS
    const isNew = (one: Entry): number => Number(justSaved.has(one.key))
    for (const { key, text } of this.onDisk().sort((a, b) => isNew(b) - isNew(a) || b.at - a.at)) {
      if (!text || count === KEEP_DRAFTS || text.length > room) this.save(key, "", 0)
      else {
        count++
        room -= text.length
      }
    }
  }

  private onDisk(): Entry[] {
    try {
      return entriesUnder(this.on, DRAFT).map((name) => entryIn(name.slice(DRAFT.length), this.on?.getItem(name) ?? ""))
    } catch {
      // Not readable now: what is on the disk stays there.
      return []
    }
  }
}

export type KeptDrafts = Pick<
  Kept,
  keyof Map<string, string> | "flush" | "lend" | "forget" | "isSaved" | "hasDisk" | "isOtherOnDisk" | "savedAt" | "copy" | "showAgain" | "isFree" | "isTouched" | "takeIn" | "showSaved"
>

export const keptDrafts = (on: TextShelf | null, waitMs = WRITE_MS): KeptDrafts => new Kept(on, waitMs)

export const drafts = keptDrafts(storage())

if (typeof addEventListener === "function") {
  addEventListener("pagehide", drafts.flush)
  addEventListener("visibilitychange", () => {
    if (document.hidden) drafts.flush()
  })
}

export type FileShelf = {
  all(): Promise<[string, unknown][]>
  put(key: string, kept: KeptFiles): Promise<void>
  drop(key: string, onlyAt?: number): Promise<void>
}

type Whose = (key: string) => { owner: string; since: number } | null

const memberOf: Whose = (key) => {
  const member = loadMember(key.slice(0, key.indexOf(":")))
  return member && { owner: ownerOf(member.access.roomId, member.identity.pk), since: member.at }
}

function isTheirs(kept: KeptFiles, me: ReturnType<Whose>): boolean {
  if (kept.owner !== undefined) return kept.owner === me?.owner
  return kept.at >= (me?.since ?? 0)
}

const fileShelf = (): FileShelf | null =>
  hasDatabase()
    ? {
        all: () => everyIn("files"),
        put: (key, kept) => change(({ files }) => void files.put(kept, key)),
        drop: (key, onlyAt) =>
          change(({ files }) => {
            if (onlyAt === undefined) files.delete(key)
            else takeFiles(files, { key, files: onlyAt })
          }),
      }
    : null

class Attached extends Map<string, Upload[]> {
  readonly loaded: Promise<void>
  private readonly touched = new Set<string>()
  private readonly stamps = new Map<string, number>()
  private newest = 0
  private readonly unsaved = new Set<string>()
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly on: FileShelf | null,
    onLoad: () => void,
    first: Promise<boolean>,
    private readonly whose: Whose
  ) {
    super()
    this.loaded = on ? this.load(on, first).then(onLoad) : Promise.resolve()
  }

  override set(key: string, files: Upload[]): this {
    super.delete(key)
    super.set(key, files)
    this.touched.add(key)
    const kept = this.keptAs(key, files)
    this.stamps.set(key, kept.at)
    this.write(
      (on) => on.put(key, kept).then(() => void this.unsaved.delete(key)),
      () => void this.unsaved.add(key)
    )
    const oldest = this.size > KEEP_FILES ? this.keys().next().value : undefined
    if (oldest !== undefined) this.delete(oldest)
    return this
  }

  override delete(key: string): boolean {
    this.touched.add(key)
    this.stamps.delete(key)
    this.write((on) => on.drop(key))
    return super.delete(key)
  }

  copy(files: Upload[], to: string): Promise<number | null> {
    const kept = this.keptAs(to, files)
    return new Promise((done) => {
      if (!this.on) return done(kept.at)
      this.write(
        (on) => on.put(to, kept).then(() => done(kept.at)),
        () => done(null)
      )
    })
  }

  async isCopyThere(key: string, at: number): Promise<boolean> {
    const saved = await this.savedNow(key)
    return this.on === null || saved?.at === at
  }

  dropCopy(key: string, at: number): void {
    this.write((on) => on.drop(key, at))
  }

  takeIn(key: string, files: Upload[], at: number): void {
    super.set(key, files)
    this.touched.add(key)
    this.stamps.set(key, at)
    this.unsaved.delete(key)
  }

  async showAgain(key: string): Promise<void> {
    const shown = this.get(key)
    const saved = await this.savedNow(key)
    if (!this.on || this.unsaved.has(key) || this.get(key) !== shown) return
    if (saved) this.takeIn(key, saved.files, saved.at)
    else {
      super.delete(key)
      this.stamps.delete(key)
    }
  }

  lend(key: string): Lent {
    this.touched.add(key)
    const files = super.delete(key) ? this.stamps.get(key) : undefined
    return { key, ...(files === undefined ? {} : { files }) }
  }

  sent(key: string): void {
    if (!this.has(key)) this.delete(key)
  }

  settled(): Promise<void> {
    return this.loaded.then(() => this.queue)
  }

  isSaved(key: string): Promise<boolean> {
    return this.settled().then(() => this.on !== null && !this.unsaved.has(key))
  }

  async isOtherOnDisk(key: string): Promise<boolean> {
    const saved = await this.savedNow(key)
    if (!this.on || this.unsaved.has(key)) return false
    return saved ? this.stamps.get(key) !== saved.at : this.has(key)
  }

  async isFree(key: string): Promise<boolean> {
    const saved = await this.savedNow(key)
    return !this.get(key)?.length && !saved
  }

  private keptAs(key: string, files: Upload[]): KeptFiles {
    this.newest = Math.max(Date.now(), this.newest + 1)
    const owner = this.whose(key)?.owner
    return { files, at: this.newest, ...(owner === undefined ? {} : { owner }) }
  }

  private async savedNow(key: string): Promise<KeptFiles | null> {
    await this.settled()
    const saved = (await this.on?.all())?.find(([name]) => name === key)?.[1]
    return isKeptFiles(saved) && isTheirs(saved, this.whose(key)) ? saved : null
  }

  private write(act: (on: FileShelf) => Promise<void>, refused: () => void = () => {}): void {
    const on = this.on
    if (!on) return
    this.queue = this.queue.then(() =>
      act(on).catch(() => {
        // The disk refused it: the images still live in memory until the window reloads.
        refused()
      })
    )
  }

  private async load(on: FileShelf, first: Promise<boolean>): Promise<void> {
    if (!(await first)) return
    const rows = await on.all().catch((): [string, unknown][] => {
      // No readable store: start with nothing attached.
      return []
    })
    const good = rows.flatMap(([key, kept]): [string, KeptFiles][] => (isKeptFiles(kept) ? [[key, kept]] : [])).sort((a, b) => a[1].at - b[1].at)
    const fresh = good.slice(-KEEP_FILES)
    this.newest = Math.max(this.newest, good.at(-1)?.[1].at ?? 0)
    const stale = new Set(rows.map(([key]) => key))
    for (const [was, kept] of fresh) {
      const key = ownKey(was)
      if (key === null) continue
      const me = this.whose(key)
      const mine = isTheirs(kept, me)
      if (key === was || !mine) stale.delete(was)
      if (!mine || this.touched.has(key)) continue
      super.set(key, kept.files)
      this.stamps.set(key, kept.at)
      if (key !== was) this.write((s) => s.put(key, { ...kept, ...(me ? { owner: me.owner } : {}) }), noteUnkept)
    }
    for (const key of stale) this.write((s) => s.drop(key))
  }
}

export type KeptAttached = Map<string, Upload[]> & Pick<Attached, "lend" | "sent" | "settled" | "isSaved" | "isOtherOnDisk" | "copy" | "isCopyThere" | "dropCopy" | "takeIn" | "showAgain" | "isFree">

export const keptAttached = (on: FileShelf | null, onLoad: () => void = () => {}, first: Promise<boolean> = Promise.resolve(true), whose: Whose = () => null): KeptAttached =>
  new Attached(on, onLoad, first, whose)

export function forgetDrafts(mine: (key: string) => boolean = () => true, kept: KeptDrafts = drafts, files: KeptAttached = attached): Promise<void> {
  const empty = () => [...files.keys()].filter(mine).map((key) => files.delete(key))
  kept.forget(mine)
  empty()
  forgetReturned(mine)
  return files.settled().then(() => {
    empty()
    return files.settled()
  })
}

function forgetReturned(mine: (key: string) => boolean): void {
  for (const key of [...returned.keys()].filter(mine)) returned.delete(key)
  for (const key of [...replies.keys()].filter(mine)) replies.delete(key)
  forgetReturnedOnDisk(mine)
}

let restored = 0

export const attached = keptAttached(fileShelf(), noteRestored, exitsFinished, memberOf)

const backs = new Map<string, number>()
const listeners = new Set<() => void>()

export type Placed = "composer" | "stash"

export function giveBack(key: string, text: string, images: readonly Upload[], stash: (key: string, text: string) => void): Placed {
  const busy = !boxIsFree(key)
  if (busy) stash(key, text)
  else {
    drafts.set(key, text)
    if (images.length) attached.set(key, [...images])
  }
  drafts.flush()
  noteBack(key)
  return busy ? "stash" : "composer"
}

export type Returned = Pick<SendExtras, "replyTo" | "replyId" | "replyFrom" | "direct" | "aim" | "dmRoom"> & { id: string; same?: string }

const returned = new Map(returnedOnDisk().filter(([key, { same }]) => !drafts.isFree(key) || hasFiles(same)))

const replies = new Map<string, Quoting>()

export const replyIn = (key: string): Quoting | null => replies.get(key) ?? null

export function chooseReply(key: string, quoting: Quoting | null): void {
  if (quoting) replies.set(key, quoting)
  else replies.delete(key)
  keepsReply(key, quoting?.kind === "message" ? quoting.to : null)
  for (const l of listeners) l()
}

export const useReplyIn = (key: string): Quoting | null => useSyncExternalStore(listen, () => replyIn(key))

export const isBoxEmpty = async (key: string): Promise<boolean> => (await attached.isFree(key)) && drafts.isFree(key) && boxIsFree(key)

const waiting = new Set<string>()

export const boxWaits = (key: string, isWaiting: boolean): void => void (isWaiting ? waiting.add(key) : waiting.delete(key))

export function boxHolds(key: string): "nothing" | "words" | "more" {
  if (attached.get(key)?.length || replies.has(key) || !repliesTo(key, null) || waiting.has(key)) return "more"
  return drafts.get(key)?.trim() ? "words" : "nothing"
}

const replySaved = (key: string): Returned | undefined => returnedOnDisk().find(([name]) => name === key)?.[1]

export async function showAgain(key: string): Promise<void> {
  await attached.showAgain(key)
  drafts.showAgain(key)
  const saved = replySaved(key)
  if (saved) returned.set(key, saved)
  noteBack(key)
}

export function isReplyOtherOnDisk(key: string): boolean {
  const [saved, known] = [replySaved(key), returned.get(key)]
  return saved !== undefined && (saved.id !== known?.id || saved.replyTo !== known.replyTo || saved.replyId !== known.replyId)
}

export const boxIsFree = (key: string): boolean => boxHolds(key) === "nothing"

export const holdsLine = (key: string): boolean => returned.get(key)?.same !== undefined

export const isBack = (key: string, id: string): boolean => returned.get(key)?.id === id

export function giveBackAs(message: Returned, key: string, text: string, images: readonly Upload[]): void {
  drafts.set(key, text)
  if (images.length) attached.set(key, [...images])
  drafts.flush()
  returned.set(key, message)
  noteBack(key)
}

export function onlyDirect(key: string, id: string): void {
  const message = returned.get(key)
  if (message && message.id === id) returned.set(key, { ...message, direct: true })
}

export function repliesTo(key: string, to: Target | null): boolean {
  const { replyTo, replyId, replyFrom } = returned.get(key) ?? {}
  if (!to) return replyTo === undefined && replyId === undefined
  return to.seq > 0 ? replyTo === to.seq : replyId !== undefined && replyId === to.local?.id && replyFrom === to.from
}

function keepsReply(key: string, to: Target | null): void {
  const message = returned.get(key)
  if (!message || repliesTo(key, to)) return
  const plain = { ...message }
  delete plain.replyTo
  delete plain.replyId
  delete plain.replyFrom
  const next = !to ? plain : to.seq > 0 ? { ...plain, replyTo: to.seq } : to.local && to.from !== undefined ? { ...plain, replyId: to.local.id, replyFrom: to.from } : plain
  returned.set(key, next)
  if (next.same !== undefined && !keepReturned(key, next)) keepReturned(key, plain)
}

export const replyBack = (key: string): number | undefined => returned.get(key)?.replyTo

export const returnedIn = (key: string): Returned | undefined => returned.get(key)

export function takeReturned(key: string): Returned | undefined {
  const message = returned.get(key)
  if (!message) return undefined
  returned.delete(key)
  dropReturned(key)
  for (const l of listeners) l()
  return message
}

export function edited(key: string): void {
  if (!holdsLine(key) || (!drafts.get(key)?.trim() && !attached.get(key)?.length)) takeReturned(key)
}

export function arrived(key: string, id: string): void {
  if (!isBack(key, id)) return
  const line = returned.get(key)
  const text = drafts.get(key) ?? ""
  if (line?.same !== undefined && (text !== text.trim() || line.same !== sameness(text, attached.get(key), answerOf(line)))) return
  emptyBox(key)
}

export function emptyBox(key: string): void {
  takeReturned(key)
  replies.delete(key)
  drafts.set(key, "")
  attached.delete(key)
  noteBack(key)
}

export function wordsBack(key: string, text: string, stash: (key: string, text: string) => void): void {
  if (drafts.get(key)?.trim() || replies.has(key)) stash(key, text)
  else drafts.set(key, text)
  drafts.flush()
  noteBack(key)
}

export function noteBack(key: string): void {
  backs.set(key, (backs.get(key) ?? 0) + 1)
  for (const l of listeners) l()
}

export function noteRestored(): void {
  restored++
  for (const l of listeners) l()
}

const listen = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export const whileBack =
  (key: string, id: string) =>
  (over: () => void): (() => void) =>
    listen(() => !isBack(key, id) && over())

export function useGivenBack(key: string): number {
  return useSyncExternalStore(listen, () => backs.get(key) ?? 0)
}

export function useRestored(): number {
  return useSyncExternalStore(listen, () => restored)
}

export function tooLong(text: string): string | null {
  const over = text.length - MAX_BODY_LENGTH
  return over > 0 ? t("chat.drafts.too.long", { length: text.length, over, limit: MAX_BODY_LENGTH }) : null
}

export function backWords(why: string, placed: Placed, images: number): string {
  const lost = placed === "stash" && images ? (images === 1 ? t("chat.drafts.lost.image") : t("chat.drafts.lost.images", { count: images })) : ""
  return placed === "composer" ? t("chat.drafts.back.composer", { why }) : t("chat.drafts.back.stash", { why, lost, keys: keysHint("S", true) })
}
