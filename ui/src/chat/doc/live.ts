import "~/i18n/en/chat-later"
import * as Y from "yjs"
import { Awareness } from "y-protocols/awareness"

import { b64url, fromB64url } from "@kiwi/core/bytes.ts"
import { attachToBlock, blocksOf, markPosted, newBlock, removeBlock, type BlockMedia } from "@kiwi/core/doc/blocks.ts"
import { DOC_LEVEL, onWriterFloor, raiseWriterFloor, writerFloor } from "@kiwi/core/doc/level.ts"
import type { PipeIn } from "@kiwi/core/doc/held-pipe.ts"
import { mirrorAware } from "@kiwi/core/doc/pipe.ts"
import type { DocBlockRef } from "@kiwi/core/protocol.ts"
import type { DocEvent, WireError } from "../../../../desktop/src/bridge.ts"
import { filesOf, withoutPictures } from "~/chat/doc/files-of"
import { forgetChannelFeeds } from "~/chat/doc/finished"
import { forgetChannelGiveBack, giveBackBlock, onForgetChannelDocs } from "~/chat/doc/give-back"
import { forgetChannelMade, madeFor, madeHere, thisWindow, type MadeLines } from "~/chat/doc/made"
import { afterUploads, startUpload, uploading } from "~/chat/doc/uploads"
import { postFinished, type Finished, type Posting } from "~/chat/doc/post"
import { withExcerpt } from "~/chat/quote"
import { t } from "~/i18n/i18n"
import { noteTyping, tracingTyping } from "~/kit/typing-hook"
import type { BlockFiles, Held, Lent, Upload } from "~/model"

export interface Shared {
  doc: Y.Doc
  awareness: Awareness
  made: MadeLines
}

export type OpenDoc = (th: string | null, on: (e: DocEvent) => void) => PipeIn

export type FindDoc = () => Promise<string | null>

interface More {
  held?: string
  box?: Lent
}

export interface Poster {
  me: string
  post: (text: string, block: DocBlockRef, reply?: { re: number; quote?: string }, media?: BlockFiles, more?: More) => Promise<boolean>
  posted?: (block: string) => boolean
  waits?: (text: string, block: string, reply?: { re: number; quote?: string }, media?: BlockFiles, more?: More & { uploads?: readonly Upload[] }) => Held | undefined
}

const moreOf = (held: Held | undefined, box: Lent | undefined): More => ({ ...(held ? { held: held.id } : {}), ...(box === undefined ? {} : { box }) })

interface Changed {
  added: number[]
  updated: number[]
  removed: number[]
}

const PIPE = Symbol("pipe")
const RECONNECT_BASE_MS = 500
const RECONNECT_MAX_MS = 30_000

export const docTag = (doc: Y.Doc): string => doc.guid.slice(0, 6)

function originOf(origin: unknown, phase: string): string | null {
  if (origin === PIPE) return phase
  if (origin instanceof Y.UndoManager) return "undo"
  if (origin === null || origin === undefined) return "app"
  return origin instanceof Object && "key" in origin && origin.key === "y-sync$" ? null : "other"
}

const said = (doc: Y.Doc): boolean => blocksOf(doc).some((b) => b.text.trim() !== "")

const whyNot = (e: WireError): string => (e.kind !== "gone" ? e.message : e.why === "removed" ? t("chat.doc.channel.removed") : t("chat.doc.channel.closed"))

export type Arrived = "coming" | "unreadable" | "whole"
const ARRIVED: readonly Arrived[] = ["coming", "unreadable", "whole"]

export class LiveDoc implements Shared {
  readonly doc = new Y.Doc()
  readonly awareness = new Awareness(this.doc)
  readonly made: MadeLines
  private pipe: PipeIn | null = null
  private current: object | null = null
  private opened: string | null = null
  private ready: boolean
  private arrived: Arrived = "coming"
  private dead = false
  private phase = "sync"
  private gaveUp = false
  private finding = false
  private checked = false
  private retryAttempt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private readonly moved = new Map<string, string>()
  private moveTo: { from: string; to: string } | null = null
  private readonly waiting = new Set<() => void>()
  private readonly unposted: { b: Finished; failed: () => void; more: More }[] = []
  private readonly posting: Posting | null
  private readonly floorOff: () => void

  constructor(
    private readonly open: OpenDoc,
    th: string | undefined,
    private readonly onFail: (why: string) => void,
    private poster?: Poster,
    private readonly find?: FindDoc,
    private readonly channel?: string
  ) {
    this.made = channel ? madeFor(channel) : madeHere
    this.ready = !th
    this.doc.on("update", this.onUpdate)
    this.doc.on("afterTransaction", this.onTransaction)
    this.awareness.on("change", this.onAware)
    this.posting = poster
      ? postFinished(
          this.doc,
          {
            me: poster.me,
            local: (origin) => origin !== PIPE,
            posted: (block) => this.poster?.posted?.(block) ?? false,
            owned: (b) => b.by === thisWindow || this.made.has(b.id),
            worked: this.made,
            hold: afterUploads,
            channel,
          },
          (b) => this.post(b)
        )
      : null
    this.floorOff = onWriterFloor(this.doc, this.holdFloor)
    if (th) this.connectKnown(th)
    else this.holdFloor()
  }

  setPoster(poster: Poster): void {
    this.poster = poster
  }

  get isReady(): boolean {
    return this.ready
  }

  get arrival(): Arrived {
    return this.arrived
  }

  whenReady(l: () => void): () => void {
    this.waiting.add(l)
    return () => void this.waiting.delete(l)
  }

  want(wanted: string | undefined): void {
    const th = wanted && (this.moved.get(wanted) ?? wanted)
    if (this.dead || !th || ((this.pipe || this.retryTimer !== null) && this.opened === th)) return
    this.gaveUp = false
    this.clearRetry()
    this.retryAttempt = 0
    this.connectKnown(th)
  }

  busy(): boolean {
    return blocksOf(this.doc).some((b) => uploading(b.id))
  }

  destroy(): void {
    this.dead = true
    this.clearRetry()
    this.posting?.stop()
    this.pipe?.close()
    this.pipe = null
    this.floorOff()
    this.doc.off("update", this.onUpdate)
    this.doc.off("afterTransaction", this.onTransaction)
    this.awareness.off("change", this.onAware)
    this.awareness.destroy()
    this.doc.destroy()
  }

  private clearRetry(): void {
    if (this.retryTimer === null) return
    clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private reconnectDelay(): number {
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.retryAttempt)
    this.retryAttempt++
    return Math.round(base * (0.5 + Math.random() * 0.5))
  }

  private scheduleReconnect(): void {
    if (this.dead || this.retryTimer !== null) return
    const delay = this.reconnectDelay()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.dead || this.gaveUp) return
      this.connect(this.opened)
    }, delay)
  }

  private connectKnown(th: string): void {
    this.connect(th)
    if (this.checked || !this.find) return
    this.checked = true
    this.find().then(
      (right) => {
        if (!right || right === th || this.dead) return
        this.moved.set(th, right)
        this.moveTo = { from: th, to: right }
        if (this.phase === "relay") this.move()
      },
      () => {
        this.checked = false
      }
    )
  }

  private move(): void {
    const to = this.moveTo
    if (!to || this.dead || this.opened !== to.from) return
    this.moveTo = null
    noteTyping(() => ({ what: "doc moved to the thread's first doc", origin: this.phase }))
    this.want(to.to)
  }

  private start(): void {
    if (this.finding) return
    if (!this.find) return this.connect(null)
    this.finding = true
    const go = (th: string | null): void => {
      this.finding = false
      if (this.dead || this.pipe || this.opened !== null) return
      this.connect(th)
    }
    this.find().then(go, () => go(null))
  }

  private connect(th: string | null): void {
    this.clearRetry()
    this.pipe?.close()
    this.pipe = null
    this.opened = th
    this.phase = this.phase === "reconnect" ? "reconnect" : "sync"
    noteTyping(() => ({ what: "doc pipe opened", origin: this.phase }))
    const token = {}
    this.current = token
    const pipe = this.open(th, (e) => {
      if (this.current === token && !this.dead) this.take(e)
    })
    if (this.current !== token) return pipe.close()
    this.pipe = pipe
    if (this.doc.store.clients.size) pipe.update(b64url(Y.encodeStateAsUpdate(this.doc)))
    pipe.aware(this.awareness.getLocalState())
  }

  private take(e: DocEvent): void {
    if (e._tag !== "Update" && e._tag !== "Aware") noteTyping(() => ({ what: `doc pipe: ${e._tag}`, origin: this.phase }))
    switch (e._tag) {
      case "Open":
        this.opened = e.th
        for (const u of this.unposted.splice(0)) {
          this.post(u.b, u.failed, u.more)
        }
        return
      case "Update":
        return Y.applyUpdate(this.doc, fromB64url(e.u), PIPE)
      case "Aware":
        return mirrorAware(this.awareness, e.u, PIPE)
      case "Ready":
        this.retryAttempt = 0
        this.phase = "relay"
        this.isNowReady(e.waiting ? "coming" : "whole")
        return this.move()
      case "Unreadable":
        return this.isNowReady("unreadable")
      case "Synced":
        return this.isNowReady("whole")
      case "Down":
        this.phase = "reconnect"
        this.current = null
        this.pipe?.close()
        this.pipe = null
        this.scheduleReconnect()
        return
      case "Failed":
        this.clearRetry()
        this.current = null
        this.pipe = null
        this.gaveUp = true
        this.onFail(whyNot(e.error))
        for (const u of this.unposted.splice(0)) u.failed()
        return this.isNowReady()
    }
  }

  get takes(): boolean {
    return !!this.poster && !this.gaveUp && !this.dead && writerFloor(this.doc) <= DOC_LEVEL
  }

  say(
    text: string,
    reply: { re: number; quote?: string } | null,
    back: (text: string) => void,
    media?: () => Promise<readonly BlockMedia[]>,
    more: { uploads?: readonly Upload[]; box?: Lent; target?: (held: string | undefined) => Promise<number | undefined> } = {}
  ): boolean {
    if (!this.poster || !this.takes) return false
    const { id } = newBlock(this.doc, "text", this.poster.me, text)
    markPosted(this.doc, id)
    const answered = reply ? { re: reply.re, ...(reply.quote ? { quote: reply.quote } : {}) } : undefined
    const held = media && this.poster.waits?.(text, id, answered, undefined, more)
    const failed = (): void => {
      if (!this.dead) removeBlock(this.doc, id)
      if (held) void held.giveBack(t("chat.message.not.sent"), () => back(text))
      else back(text)
    }
    if (!media) {
      this.post({ id, text, ...answered }, failed, moreOf(undefined, more.box))
      return true
    }
    const done = startUpload(id)
    const { target } = more
    const aimed = async () => (reply && target ? await target(held?.id) : reply?.re)
    aimed()
      .then(async (re) => ({ re, m: await media() }))
      .then(
        ({ re, m }) => {
          if (this.dead) return
          attachToBlock(this.doc, id, m)
          const said =
            blocksOf(this.doc)
              .find((b) => b.id === id)
              ?.text.trim() ?? text
          this.post(
            { id, ...(re === undefined && reply?.quote ? { text: withExcerpt(reply.quote, said) } : { text: said }), ...(answered && re !== undefined ? { ...answered, re } : {}) },
            failed,
            moreOf(held, more.box)
          )
        },
        () => {
          if (!this.dead) failed()
        }
      )
      .finally(done)
    return true
  }

  private post(b: Finished, failed: () => void = () => giveBackBlock(b.id, this.channel), more: More = {}): void {
    if (!this.poster || this.dead) return
    if (this.gaveUp) return failed()
    const media = filesOf(this.doc, b.id)
    const text = withoutPictures(b.text, media.imgs)
    const reply = b.re ? { re: b.re, ...(b.quote ? { quote: b.quote } : {}) } : undefined
    const files = media.imgs.length || media.files.length ? media : undefined
    if (this.opened === null) {
      const held = this.poster.waits?.(text, b.id, reply, files, more)
      const back = (): void => {
        if (held && held.id !== more.held) void held.giveBack(t("chat.message.not.sent"), failed)
        else failed()
      }
      this.unposted.push({ b, failed: back, more: held ? moreOf(held, more.box) : more })
      return
    }
    void this.poster
      .post(text, { th: this.opened, id: b.id }, reply, files, more)
      .then((went) => {
        if (!went) failed()
      })
      .catch(() => {
        // A rejected post rolls back the block the same way a refused send does, so the line is never stuck marked posted.
        failed()
      })
  }

  private readonly holdFloor = (): void => {
    if (!this.dead && this.ready && !this.gaveUp) raiseWriterFloor(this.doc, DOC_LEVEL)
  }

  private isNowReady(arrived: Arrived = "coming"): void {
    const further = ARRIVED.indexOf(arrived) > ARRIVED.indexOf(this.arrived)
    if (this.ready && !further) return
    if (further) this.arrived = arrived
    if (!this.ready) {
      this.ready = true
      this.holdFloor()
    }
    for (const l of [...this.waiting]) l()
  }

  private readonly onUpdate = (u: Uint8Array, origin: unknown): void => {
    if (origin === PIPE || this.dead) return
    if (this.pipe) this.pipe.update(b64url(u))
    else if (!this.gaveUp && this.opened === null && this.retryTimer === null && said(this.doc)) this.start()
  }

  private readonly onTransaction = (tr: Y.Transaction): void => {
    if (!tracingTyping() || (tr.changed.size === 0 && tr.deleteSet.clients.size === 0)) return
    const origin = originOf(tr.origin, this.phase)
    if (origin) noteTyping(() => ({ what: "doc changed", origin, count: tr.changed.size, doc: docTag(this.doc) }))
  }

  private readonly onAware = (_: Changed, origin: unknown): void => {
    if (origin === "local") this.pipe?.aware(this.awareness.getLocalState())
  }
}

const KEEP_MS = 60_000

interface Kept {
  live: LiveDoc
  users: number
  timer: ReturnType<typeof setTimeout> | null
  posters: Poster[]
}

const kept = new Map<string, Kept>()

export function holdDoc(key: string, make: () => LiveDoc, poster?: Poster): { live: LiveDoc; release: () => void } {
  const had = kept.get(key)
  const k: Kept = had ?? { live: make(), users: 0, timer: null, posters: [] }
  if (k.timer) clearTimeout(k.timer)
  k.timer = null
  k.users++
  if (poster) {
    k.posters.push(poster)
    k.live.setPoster(poster)
  }
  kept.set(key, k)
  let done = false
  return {
    live: k.live,
    release: () => {
      if (done) return
      done = true
      if (poster) {
        const at = k.posters.lastIndexOf(poster)
        if (at >= 0) k.posters.splice(at, 1)
        const active = k.posters.at(-1)
        if (active) k.live.setPoster(active)
      }
      if (--k.users > 0) return
      const drop = (): void => {
        if (k.users > 0 || kept.get(key) !== k) return
        if (k.live.busy()) return void (k.timer = setTimeout(drop, KEEP_MS))
        kept.delete(key)
        k.live.destroy()
      }
      k.timer = setTimeout(drop, KEEP_MS)
    },
  }
}

export function forgetChannelDocs(code: string): void {
  const prefix = `${code}\n`
  for (const [key, k] of [...kept]) {
    if (!key.startsWith(prefix)) continue
    if (k.timer) clearTimeout(k.timer)
    kept.delete(key)
    k.live.destroy()
  }
  forgetChannelFeeds(code)
  forgetChannelMade(code)
  forgetChannelGiveBack(code)
}

onForgetChannelDocs(forgetChannelDocs)

export interface LiveDocTimes {
  wait: number
  linger: number
}

export function withLiveDoc(open: OpenDoc, th: string, times: LiveDocTimes, run: (doc: Y.Doc) => boolean, needs: "ready" | "whole" = "ready"): Promise<boolean> {
  return new Promise((done) => {
    let failed = false
    let settled = false
    let late: ReturnType<typeof setTimeout> | null = null
    let off: (() => void) | null = null
    const live = new LiveDoc(open, th, () => void (failed = true))
    const finish = (changed: boolean): void => {
      if (settled) return
      settled = true
      if (late) clearTimeout(late)
      off?.()
      setTimeout(() => live.destroy(), changed ? times.linger : 0)
      done(changed)
    }
    const ready = (): void => {
      if (failed || needs === "ready" || live.arrival === "whole") finish(!failed && run(live.doc))
    }
    if (live.isReady) ready()
    if (settled) return
    late = setTimeout(() => finish(false), times.wait)
    off = live.whenReady(ready)
  })
}
