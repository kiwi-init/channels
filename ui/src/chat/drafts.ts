import { useSyncExternalStore } from "react"

import { loadMember } from "@kiwi/channel/store.ts"
import { MAX_BODY_LENGTH } from "@kiwi/core/protocol.ts"
import { boxOf, moveOver, noteUnkept, ownKey } from "~/chat/box-key"
import { change, everyIn, hasDatabase } from "~/chat/kept-db"
import { t } from "~/i18n/i18n"
import { exitsFinished } from "~/live/unsent-exit"
import { isKeptFiles, ownerOf, type KeptFiles } from "~/live/unsent-shelf"
import { type Lent, type SendExtras, type Upload, type Where } from "~/model"
import { keysHint } from "~/kit/keys"

export const composerKey = (code: string, where: Where, inThread?: number): string => `${boxOf(code)}${JSON.stringify(where)}:${inThread ?? ""}`

type Shelf = Pick<Storage, "getItem" | "setItem" | "removeItem">

const SAVED = "kiwi:drafts"
const WRITE_MS = 500
const KEEP_DRAFTS = 50
const KEEP_CHARS = 1_000_000
const KEEP_FILES = 20

function shelf(pick: () => Storage): Shelf | null {
  try {
    return pick()
  } catch {
    // No storage (tests, a locked-down page): drafts last until the window reloads.
    return null
  }
}

function saved(on: Shelf | null): { all: [string, string][]; moved: boolean } {
  try {
    const got: unknown = JSON.parse(on?.getItem(SAVED) ?? "{}")
    if (typeof got !== "object" || got === null) return { all: [], moved: false }
    const all = Object.entries(got).flatMap(([was, text]: [string, unknown]): [string, string][] => {
      const key = ownKey(was)
      return key !== null && typeof text === "string" && text.trim() ? [[key, text]] : []
    })
    return { all, moved: Object.keys(got).some((key) => ownKey(key) !== key) }
  } catch {
    // Junk in storage: start with no saved drafts.
    return { all: [], moved: false }
  }
}

function newestThatFit(all: Iterable<[string, string]>): [string, string][] {
  const kept: [string, string][] = []
  let room = KEEP_CHARS
  for (const [key, text] of [...all].reverse()) {
    if (kept.length === KEEP_DRAFTS) break
    if (!text.trim() || text.length > room) continue
    room -= text.length
    kept.unshift([key, text])
  }
  return kept
}

export type Loan = { back: () => boolean; gone: () => void }

class Kept extends Map<string, string> {
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly lent = new Set<{ key: string; text: string }>()

  constructor(
    private readonly on: Shelf | null,
    private readonly waitMs: number,
    before: Shelf | null
  ) {
    const { all, moved } = saved(on)
    super(all)
    const carried = saved(before).all.filter(([key]) => !super.has(key))
    for (const [key, text] of carried) super.set(key, text)
    if (on && moved) moveOver(on, SAVED, () => this.write())
    else if (carried.length) this.write()
    try {
      before?.removeItem(SAVED)
    } catch {
      // The old session copy stays: it is read again, and never beats a newer draft.
    }
  }

  override set(key: string, text: string): this {
    const emptied = !text.trim() && !!super.get(key)?.trim()
    super.delete(key)
    super.set(key, text)
    this.soon()
    if (emptied) this.flush()
    return this
  }

  override delete(key: string): boolean {
    const had = super.delete(key)
    if (had) this.soon()
    return had
  }

  lend(key: string): Loan {
    const loan = { key, text: this.get(key) ?? "" }
    this.lent.add(loan)
    this.set(key, "")
    const end = (): boolean => {
      const had = this.lent.delete(loan)
      if (had) this.soon()
      return had
    }
    return { back: end, gone: () => void end() }
  }

  forget(mine: (key: string) => boolean): void {
    for (const key of [...this.keys()].filter(mine)) this.delete(key)
    for (const loan of [...this.lent].filter(({ key }) => mine(key))) this.lent.delete(loan)
    this.soon()
    this.flush()
  }

  private withLent(): Map<string, string> {
    const all = new Map<string, string>(this)
    for (const { key, text } of this.lent) all.set(key, [text, all.get(key) ?? ""].filter((words) => words.trim()).join("\n\n"))
    return all
  }

  flush = (): void => {
    if (this.timer === null) return
    clearTimeout(this.timer)
    this.write()
  }

  private soon(): void {
    if (this.on) this.timer ??= setTimeout(() => this.write(), this.waitMs)
  }

  private write(): boolean {
    this.timer = null
    if (!this.on) return false
    const kept = newestThatFit(this.withLent())
    try {
      if (kept.length) this.on.setItem(SAVED, JSON.stringify(Object.fromEntries(kept)))
      else this.on.removeItem(SAVED)
      return true
    } catch {
      // Storage full or off: the draft still lives in memory until the window reloads.
      return false
    }
  }
}

export type KeptDrafts = Map<string, string> & { flush: () => void; lend: (key: string) => Loan; forget: (mine: (key: string) => boolean) => void }

export const keptDrafts = (on: Shelf | null, waitMs = WRITE_MS, before: Shelf | null = null): KeptDrafts => new Kept(on, waitMs, before)

export const drafts = keptDrafts(
  shelf(() => localStorage),
  WRITE_MS,
  shelf(() => sessionStorage)
)

if (typeof addEventListener === "function") {
  addEventListener("pagehide", drafts.flush)
  addEventListener("visibilitychange", () => {
    if (document.hidden) drafts.flush()
  })
}

export type FileShelf = {
  all(): Promise<[string, unknown][]>
  put(key: string, kept: KeptFiles): Promise<void>
  drop(key: string): Promise<void>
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
        drop: (key) => change(({ files }) => void files.delete(key)),
      }
    : null

class Attached extends Map<string, Upload[]> {
  readonly loaded: Promise<void>
  private readonly touched = new Set<string>()
  private readonly stamps = new Map<string, number>()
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
    const at = Math.max(Date.now(), ...[...this.stamps.values()].map((had) => had + 1))
    this.stamps.set(key, at)
    const owner = this.whose(key)?.owner
    this.write((on) => on.put(key, { files, at, ...(owner === undefined ? {} : { owner }) }))
    const oldest = this.size > KEEP_FILES ? this.keys().next().value : undefined
    if (oldest !== undefined) this.delete(oldest)
    return this
  }

  override delete(key: string): boolean {
    this.touched.add(key)
    this.write((on) => on.drop(key))
    return super.delete(key)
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

export type KeptAttached = Map<string, Upload[]> & { lend: (key: string) => Lent; sent: (key: string) => void; settled: () => Promise<void> }

export const keptAttached = (on: FileShelf | null, onLoad: () => void = () => {}, first: Promise<boolean> = Promise.resolve(true), whose: Whose = () => null): KeptAttached =>
  new Attached(on, onLoad, first, whose)

const ofChannel =
  (code: string) =>
  (key: string): boolean =>
    key.startsWith(`${code}:`)

export function forgetDrafts(code?: string, kept: KeptDrafts = drafts, files: KeptAttached = attached): Promise<void> {
  const mine = code === undefined ? () => true : ofChannel(code)
  const empty = () => [...files.keys()].filter(mine).map((key) => files.delete(key))
  kept.forget(mine)
  empty()
  return files.settled().then(() => {
    empty()
    return files.settled()
  })
}

let restored = 0

export const attached = keptAttached(
  fileShelf(),
  () => {
    restored++
    for (const l of listeners) l()
  },
  exitsFinished,
  memberOf
)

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

export type Returned = Pick<SendExtras, "replyTo" | "replyId" | "direct"> & { id: string }

const returned = new Map<string, Returned>()

export const boxIsFree = (key: string): boolean => !drafts.get(key)?.trim() && !attached.get(key)?.length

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

export function takeReturned(key: string): Returned | undefined {
  const message = returned.get(key)
  returned.delete(key)
  return message
}

export function arrived(key: string, id: string): void {
  if (!isBack(key, id)) return
  returned.delete(key)
  drafts.set(key, "")
  attached.delete(key)
  noteBack(key)
}

export function wordsBack(key: string, text: string, stash: (key: string, text: string) => void): void {
  if (drafts.get(key)?.trim()) stash(key, text)
  else drafts.set(key, text)
  drafts.flush()
  noteBack(key)
}

function noteBack(key: string): void {
  backs.set(key, (backs.get(key) ?? 0) + 1)
  for (const l of listeners) l()
}

const listen = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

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
