import "~/i18n/en/chat-later"
import "~/styles/thread-doc.css"

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type CSSProperties, type RefObject } from "react"
import { createPortal } from "react-dom"
import type { Node } from "prosemirror-model"
import { EditorState, Plugin, type Transaction } from "prosemirror-state"
import { Decoration, DecorationSet, EditorView, type DecorationSource, type NodeView } from "prosemirror-view"
import { yCursorPlugin, ySyncPlugin, ySyncPluginKey } from "y-prosemirror"
import * as Y from "yjs"

import { blockAt, continues, emptyHidden, isEmpty, unreply, type Made } from "~/chat/doc/blocks"
import { filesOf } from "~/chat/doc/files-of"
import { caretAwareness, caretShown, toneOf } from "~/chat/doc/carets"
import { writeOwnLinesOnly } from "~/chat/doc/own-writes"
import { docTag, holdDoc, LiveDoc, type Arrived, type Poster, type Shared } from "~/chat/doc/live"
import { noteTyping, setTypingFocus, tracingTyping, type TypingFocus } from "~/kit/typing-hook"
import { linksPlugin } from "~/chat/doc/links"
import { fileView, imageView, putAll, type DocMedia } from "~/chat/doc/media"
import { blocksOf, richBlocks } from "@kiwi/core/doc/blocks.ts"
import { docFeed, latestLines, oldestAt, setDocFeed, withSaved } from "~/chat/doc/feed-of"
import { postedBlocks } from "~/chat/doc/posted"
import { attrsOf, FRAGMENT, isBack, isSent, schema, type BlockAttrs } from "~/chat/doc/schema"
import { withNames } from "~/chat/linked"
import { withExcerpt } from "~/chat/quote"
import { preview } from "~/chat/reply"
import { letSay } from "~/chat/doc/sayer"
import { DOC_LEVEL, onWriterFloor, writerFloor } from "@kiwi/core/doc/level.ts"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { tr } from "~/i18n/rich"
import { Icon } from "~/kit/icons"
import { cx } from "~/kit/bits"
import { clock } from "~/kit/time"
import { announce } from "~/kit/toasts"
import type { Channel, Message, QuestionAsk, Where } from "~/model"
import { nickname } from "~/names"
import { wordsRaw } from "~/words"
import { useAct, useGo, useActions, useAppAccount } from "~/nav"
import { keysHint } from "~/kit/keys"
import { personGo } from "~/person-go"
import { viewImage } from "~/chat/image-view"
import { Wait } from "~/kit/wait"

const QuestionCard = lazy(() => import("~/chat/question-card"))

const IDLE_MS = 4000

type HeadList = readonly (readonly [HTMLElement, number, BlockAttrs])[]

class Heads {
  private all = new Map<HTMLElement, { key: number; attrs: BlockAttrs }>()
  private list: HeadList = []
  private heard = new Set<() => void>()
  private next = 0
  private queued = false

  set(el: HTMLElement, attrs: BlockAttrs): void {
    const was = this.all.get(el)
    if (
      was &&
      was.attrs.id === attrs.id &&
      was.attrs.author === attrs.author &&
      was.attrs.kind === attrs.kind &&
      was.attrs.at === attrs.at &&
      was.attrs.re === attrs.re &&
      was.attrs.quote === attrs.quote
    )
      return
    this.all.set(el, { key: was?.key ?? this.next++, attrs })
    this.changed()
  }

  drop(el: HTMLElement): void {
    if (this.all.delete(el)) this.changed()
  }

  subscribe = (f: () => void): (() => void) => {
    this.heard.add(f)
    return () => this.heard.delete(f)
  }

  snapshot = (): HeadList => this.list

  private changed(): void {
    if (this.queued) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      this.list = [...this.all].map(([el, v]) => [el, v.key, v.attrs] as const)
      for (const f of this.heard) f()
    })
  }
}

interface Painted {
  node: Node
  hide(hidden: boolean): void
}

const isBare = (decorations: readonly Decoration[]): boolean => decorations.some((d) => (d.spec as { bare?: boolean } | undefined)?.bare === true)

class BareBlockView implements NodeView, Painted {
  dom: HTMLElement

  constructor(
    public node: Node,
    private shown: Map<HTMLElement, Painted>
  ) {
    this.dom = document.createElement("section")
    this.dom.className = "blk is-hidden"
    this.dom.dataset.kind = attrsOf(node).kind
    this.dom.dataset.block = attrsOf(node).id
    this.shown.set(this.dom, this)
  }

  hide(): void {}

  update(node: Node, decorations: readonly Decoration[]): boolean {
    if (node.type !== this.node.type || !isBare(decorations)) return false
    this.node = node
    this.dom.dataset.kind = attrsOf(node).kind
    this.dom.dataset.block = attrsOf(node).id
    return true
  }

  ignoreMutation(): boolean {
    return true
  }

  destroy(): void {
    this.shown.delete(this.dom)
  }
}

class BlockView implements NodeView, Painted {
  dom: HTMLElement
  contentDOM: HTMLElement
  private head: HTMLElement
  private foot: HTMLElement
  private hidden = false

  constructor(
    public node: Node,
    private heads: Heads,
    private feet: Heads,
    private shown: Map<HTMLElement, Painted>
  ) {
    this.dom = document.createElement("section")
    this.dom.className = "blk"
    this.head = document.createElement("div")
    this.head.className = "blk-head"
    this.head.contentEditable = "false"
    this.contentDOM = document.createElement("div")
    this.contentDOM.className = "blk-body"
    this.foot = document.createElement("div")
    this.foot.className = "blk-foot"
    this.foot.contentEditable = "false"
    this.dom.append(this.head, this.contentDOM, this.foot)
    this.shown.set(this.dom, this)
    this.paint()
    noteTyping(() => ({ what: "line mounted", block: attrsOf(node).id }))
  }

  private paint(): void {
    const a = attrsOf(this.node)
    this.dom.dataset.kind = a.kind
    this.dom.dataset.block = a.id
    if (this.hidden) return
    this.heads.set(this.head, a)
    this.feet.set(this.foot, a)
  }

  hide(hidden: boolean): void {
    if (this.hidden === hidden) return
    this.hidden = hidden
    if (!hidden) return this.paint()
    this.heads.drop(this.head)
    this.feet.drop(this.foot)
  }

  update(node: Node, decorations: readonly Decoration[]): boolean {
    if (node.type !== this.node.type || isBare(decorations)) return false
    this.node = node
    this.paint()
    return true
  }

  stopEvent(e: Event): boolean {
    return e.target instanceof globalThis.Node && (this.head.contains(e.target) || this.foot.contains(e.target))
  }

  ignoreMutation(m: MutationRecord | { type: "selection"; target: globalThis.Node }): boolean {
    return (m.type === "attributes" && m.target === this.dom) || this.head.contains(m.target) || this.foot.contains(m.target)
  }

  destroy(): void {
    noteTyping(() => ({ what: "line unmounted", block: attrsOf(this.node).id }))
    this.heads.drop(this.head)
    this.feet.drop(this.foot)
    this.shown.delete(this.dom)
  }
}

interface Drafts {
  posted: (block: string) => boolean
  inFeed: (block: string) => boolean
  made: Made
  version: number
}

function paintRuns(root: HTMLElement, shown: Map<HTMLElement, Painted>, me: string, here: string | null, drafts: Drafts): void {
  let prev: Node | undefined
  const last = new Map<string, HTMLElement>()
  for (const el of root.children) {
    if (!(el instanceof HTMLElement)) continue
    const view = shown.get(el)
    const node = view?.node
    if (!view || !node) continue
    const a = attrsOf(node)
    const empty = isEmpty(node)
    const mine = a.author === me
    const hidden = emptyHidden(node, me, here, drafts.made) || drafts.posted(a.id) || drafts.inFeed(a.id)
    view.hide(hidden)
    el.classList.toggle("is-cont", !hidden && continues(prev, node))
    el.classList.toggle("is-empty", empty)
    el.classList.toggle("is-mine", mine)
    el.classList.toggle("is-hidden", hidden)
    el.classList.toggle("is-draft", !hidden && isBack(node))
    if (a.kind === "text" && !empty) last.set(a.author, el)
    if (!hidden) prev = node
  }
  for (const el of last.values()) {
    const node = shown.get(el)?.node
    if (node && !isSent(node) && !drafts.posted(attrsOf(node).id)) el.classList.add("is-draft")
  }
}

function hereOf(state: EditorState): string | null {
  const at = blockAt(state)
  return at ? attrsOf(at.node).id : null
}

function barePlugin(drafts: RefObject<Drafts>): Plugin {
  let made: { doc: Node; version: number; set: DecorationSet } | null = null
  return new Plugin({
    props: {
      decorations: (state): DecorationSource => {
        const d = drafts.current
        if (made && made.doc === state.doc && made.version === d.version) return made.set
        const bare: Decoration[] = []
        state.doc.forEach((node, pos) => {
          const id = attrsOf(node).id
          if (d.posted(id) || d.inFeed(id)) bare.push(Decoration.node(pos, pos + node.nodeSize, {}, { bare: true }))
        })
        made = { doc: state.doc, version: d.version, set: DecorationSet.create(state.doc, bare) }
        return made.set
      },
    },
  })
}

function runsPlugin(shown: Map<HTMLElement, Painted>, me: string, drafts: RefObject<Drafts>): Plugin {
  return new Plugin({
    view: (view) => {
      let here = hereOf(view.state)
      paintRuns(view.dom, shown, me, here, drafts.current)
      let painted = drafts.current.version
      return {
        update: (v, prev) => {
          const now = hereOf(v.state)
          if (v.state.doc === prev.doc && painted === drafts.current.version && now === here) return
          painted = drafts.current.version
          here = now
          paintRuns(v.dom, shown, me, here, drafts.current)
        },
      }
    },
  })
}

function mentionView(name: (handle: string) => string): (node: Node) => NodeView {
  return (node) => {
    const dom = document.createElement("span")
    dom.className = "doc-mention"
    dom.dataset.mention = String(node.attrs.name)
    dom.textContent = `@${name(String(node.attrs.name))}`
    return { dom, ignoreMutation: () => true }
  }
}

function remote(tr: Transaction): boolean {
  const meta: unknown = tr.getMeta(ySyncPluginKey)
  return !!meta && typeof meta === "object" && "isChangeOrigin" in meta && !!meta.isChangeOrigin
}

function lineLength(doc: Node, id: string): number {
  let len = -1
  doc.forEach((n) => {
    if (attrsOf(n).id === id) len = n.textContent.length
  })
  return len
}

function storedLength(node: Y.XmlElement | Y.XmlText | Y.XmlHook): number {
  if (node instanceof Y.XmlText) return node.length
  if (!(node instanceof Y.XmlElement)) return 0
  return node.toArray().reduce((n, c) => n + storedLength(c), 0)
}

function textLength(node: Node): number {
  let n = 0
  node.descendants((c) => void (n += c.isText ? (c.text?.length ?? 0) : 0))
  return n
}

function focusOf(view: EditorView, doc: Y.Doc): TypingFocus | null {
  const here = blockAt(view.state)
  const id = here ? attrsOf(here.node).id : ""
  if (!here || !id) return null
  const el = doc
    .getXmlFragment(FRAGMENT)
    .toArray()
    .find((n) => n instanceof Y.XmlElement && n.getAttribute("id") === id)
  return { block: id, doc: docTag(doc), editor: textLength(here.node), stored: el ? storedLength(el) : -1 }
}

function noteEdit(before: EditorState, after: EditorState, tr: Transaction, doc: Y.Doc): void {
  const here = blockAt(before)
  const id = here ? attrsOf(here.node).id : ""
  const meta: unknown = tr.getMeta(ySyncPluginKey)
  const undo = !!meta && typeof meta === "object" && "isUndoRedoOperation" in meta && !!meta.isUndoRedoOperation
  noteTyping(() => ({
    what: remote(tr) ? "editor redrew from the doc" : "edit",
    origin: remote(tr) ? (undo ? "undo" : "doc") : "you",
    block: id,
    before: lineLength(before.doc, id),
    after: lineLength(after.doc, id),
    count: tr.steps.length,
    doc: docTag(doc),
  }))
}

function caretBuilder(seen: Map<number, { key: string; at: number }>) {
  return (user: { name: string; color: string; tone?: string }, clientId: number): HTMLElement => {
    const el = document.createElement("span")
    el.className = "doc-caret"
    el.style.setProperty("--member", `var(--c-${toneOf(user)})`)
    const tag = document.createElement("span")
    tag.className = "doc-caret-tag"
    tag.textContent = user.name
    const since = Date.now() - (seen.get(clientId)?.at ?? Date.now())
    tag.style.animationDelay = `${-Math.min(since, IDLE_MS)}ms`
    el.append(tag)
    return el
  }
}

function shareSelection(view: EditorView, shared: Shared, me: string): void {
  const { from, to } = view.state.selection
  const here = blockAt(view.state)
  const block = here ? attrsOf(here.node).id : null
  const text = from === to ? "" : view.state.doc.textBetween(from, to, "\n", "￼").slice(0, 2000)
  const was: unknown = shared.awareness.getLocalState()?.kiwi
  const next = { author: me, selection: block ? { block, text } : null }
  if (JSON.stringify(was) !== JSON.stringify(next)) shared.awareness.setLocalStateField("kiwi", next)
}

interface ViewOpts {
  name: (handle: string) => string
  drafts: RefObject<Drafts>
  media: () => DocMedia | null
}

const openImage = viewImage

function makeView(mount: HTMLElement, shared: Shared, me: string, heads: Heads, feet: Heads, opts: ViewOpts): { view: EditorView; stop: () => void } {
  const seen = new Map<number, { key: string; at: number }>()
  const shown = new Map<HTMLElement, Painted>()
  const watch = ({ added, updated }: { added: number[]; updated: number[] }) => {
    const states = shared.awareness.getStates()
    for (const id of [...added, ...updated]) {
      const key = JSON.stringify(states.get(id)?.cursor ?? null)
      if (seen.get(id)?.key !== key) seen.set(id, { key, at: Date.now() })
    }
  }
  shared.awareness.on("change", watch)
  const state = EditorState.create({
    schema,
    plugins: [
      ySyncPlugin(shared.doc.getXmlFragment(FRAGMENT)),
      yCursorPlugin(caretAwareness(shared.awareness), {
        awarenessStateFilter: caretShown(me),
        cursorBuilder: caretBuilder(seen),
        selectionBuilder: (u: { color: string; tone?: string }) => ({ class: "doc-sel", style: `--member: var(--c-${toneOf(u)})` }),
      }),
      linksPlugin(),
      barePlugin(opts.drafts),
      runsPlugin(shown, me, opts.drafts),
    ],
  })
  const own = writeOwnLinesOnly(state, () => (view.isDestroyed ? null : view))
  const view: EditorView = new EditorView(mount, {
    state,
    editable: () => false,
    attributes: { class: "doc", role: "textbox", "aria-multiline": "true", "aria-label": t("chat.doc.editor.thread") },
    nodeViews: {
      block: (node, _view, _getPos, decorations) => (isBare(decorations) ? new BareBlockView(node, shown) : new BlockView(node, heads, feet, shown)),
      mention: mentionView(opts.name),
      image: imageView(opts.media, openImage),
      file: fileView(opts.media),
    },
    dispatchTransaction(this: EditorView, tr) {
      if (this.isDestroyed) return
      const before = this.state
      const next = this.state.apply(tr)
      if (tr.docChanged && !remote(tr)) own?.touched(before.doc, next.doc)
      this.updateState(next)
      if (tr.docChanged && tracingTyping()) noteEdit(before, this.state, tr, shared.doc)
      if (tr.selectionSet || tr.docChanged) shareSelection(this, shared, me)
    },
  })
  return {
    view,
    stop: () => {
      own?.stop()
      shared.awareness.off("change", watch)
    },
  }
}

function ReplyLine({ channel, to, quote, onClose }: { channel: Channel; to: Message | undefined; quote: string | null; onClose: (() => void) | null }) {
  const line = quote ? quote.replace(/\s+/g, " ") : to ? withNames(wordsRaw(to.text), channel.nicknames, preview) : ""
  return (
    <div className={cx("compose-reply", "blk-re", quote && "is-excerpt")}>
      <Icon name="reply" size={13} />
      <span className="compose-reply-text">
        {tr(quote ? "chat.doc.editor.quoting" : "chat.doc.editor.replying.to", { name: to && <b>{nickname(channel, to.from)}</b> })}{" "}
        <span className={quote ? "compose-reply-excerpt" : "dim"}>{quote ? `“${line.slice(0, 160)}${line.length > 160 ? "…" : ""}”` : line.slice(0, 160)}</span>
      </span>
      {onClose && (
        <button type="button" className="compose-reply-x" aria-label={t("chat.doc.editor.cancel.reply")} title={t("chat.doc.editor.cancel.reply.esc")} onClick={onClose}>
          <Icon name="close" size={13} />
        </button>
      )}
    </div>
  )
}

function Head({ channel, attrs, replyTo, onUnreply }: { channel: Channel; attrs: BlockAttrs; replyTo: Message | undefined; onUnreply: (id: string) => void }) {
  const go = useGo()
  if (!attrs.author) return null
  return (
    <>
      {attrs.re !== null && <ReplyLine channel={channel} to={replyTo} quote={attrs.quote} onClose={attrs.author === channel.you ? () => onUnreply(attrs.id) : null} />}
      <span className="blk-line">
        <button type="button" className="msg-name" title={clock(attrs.at)} onClick={() => go(personGo(channel, attrs.author))}>
          {nickname(channel, attrs.author)}
        </button>
        {(attrs.kind === "tool" || attrs.kind === "comment") && <span className="blk-kind">{t(KINDS[attrs.kind])}</span>}
      </span>
    </>
  )
}

const KINDS: Record<"tool" | "comment", Key> = { tool: "chat.doc.editor.kind.tool", comment: "chat.doc.editor.kind.comment" }

function ThreadDoc({ channel, where, thread, shared, arrival, media = null }: { channel: Channel; where: Where; thread: string; shared: Shared; arrival: Arrived; media?: DocMedia | null }) {
  const mount = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const [heads] = useState(() => new Heads())
  const list = useSyncExternalStore(heads.subscribe, heads.snapshot)
  const [feet] = useState(() => new Heads())
  const footList = useSyncExternalStore(feet.subscribe, feet.snapshot)
  const bySeq = useMemo(() => new Map(channel.messages.map((m) => [m.seq, m])), [channel.messages])
  const asked = useMemo(() => {
    const out = new Map<string, QuestionAsk>()
    const asksById = new Map(channel.asks.map((a) => [a.id, a]))
    for (const m of channel.messages) {
      const ask = m.block && m.ask ? asksById.get(m.ask) : undefined
      if (m.block && ask?.kind === "question") out.set(m.block, ask)
    }
    return out
  }, [channel.messages, channel.asks])
  const me = channel.you
  const you = channel.people.find((p) => p.you)
  const actions = useActions()
  const account = useAppAccount()
  const tooOld = useSyncExternalStore(
    (on) => onWriterFloor(shared.doc, on),
    () => writerFloor(shared.doc) > DOC_LEVEL
  )
  const latest = useRef(channel)
  const drafts = useRef<Drafts>({ posted: () => false, inFeed: () => false, made: (block) => shared.made.has(block), version: 0 })
  const sent = useMemo(() => postedBlocks(channel.messages), [channel.messages])
  const feedKey = `${channel.code}\n${thread}`
  const [open, setOpen] = useState(false)
  const since = useMemo(() => oldestAt(channel.messages), [channel.messages])
  const atOpening = useMemo(() => latestLines(feedKey), [feedKey])
  const saved = arrival === "whole" ? undefined : (atOpening ?? channel.docLines?.[thread])
  const met = useRef(new Set<string>())

  useLayoutEffect(() => {
    let active = true
    let frame: number | null = null
    let queued = false
    const publish = (redraw: boolean) => {
      if (!active) return
      const blocks = blocksOf(shared.doc)
      const rich = richBlocks(shared.doc)
      const own = docFeed(blocks, rich, sent, since, (block) => filesOf(shared.doc, block))
      const here = new Set(blocks.map((b) => b.id))
      for (const id of here) met.current.add(id)
      const feed = saved ? withSaved(own, saved, arrival === "coming" ? here : new Set(), met.current, sent) : own
      setDocFeed(feedKey, feed)
      setOpen(blocks.some((b) => !sent.has(b.id) && !feed.hidden.has(b.id) && (b.text.trim() !== "" || rich.get(b.id)?.media === true)))
      actions.keepDocLines(channel.code, thread, feed.lines, arrival === "whole" ? "replace" : "add")
      drafts.current = {
        posted: (block) => sent.has(block),
        inFeed: (block) => feed.hidden.has(block),
        made: (block) => shared.made.has(block),
        version: drafts.current.version + 1,
      }
      if (redraw && view.current && !view.current.isDestroyed) view.current.setProps({})
    }
    const schedule = () => {
      if (typeof requestAnimationFrame === "function") {
        if (frame !== null) return
        frame = requestAnimationFrame(() => {
          frame = null
          publish(true)
        })
        return
      }
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        publish(true)
      })
    }
    publish(true)
    shared.doc.on("update", schedule)
    return () => {
      const pending = frame !== null || queued
      shared.doc.off("update", schedule)
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
      queued = false
      if (pending) publish(false)
      active = false
    }
  }, [sent, since, saved, arrival, shared, feedKey, actions, channel.code, thread])
  const mediaRef = useRef(media)

  const dropReply = (id: string) => {
    const v = view.current
    const tr = v ? unreply(v.state, id) : null
    if (v && tr) v.dispatch(tr)
  }

  useLayoutEffect(() => {
    latest.current = channel
    mediaRef.current = media
  })

  useLayoutEffect(() => {
    const el = mount.current
    if (!el || !open) return
    const built = makeView(el, shared, me, heads, feet, {
      name: (handle) => nickname(latest.current, handle),
      drafts,
      media: () => mediaRef.current,
    })
    const v = built.view
    view.current = v
    noteTyping(() => ({ what: "editor mounted" }))
    const unfocus = setTypingFocus(() => focusOf(v, shared.doc))
    return () => {
      noteTyping(() => ({ what: "editor unmounted", count: 0 }))
      unfocus()
      built.stop()
      v.destroy()
      view.current = null
    }
  }, [open, shared, me, heads, feet])

  useEffect(() => {
    shared.awareness.setLocalStateField("user", { name: nickname(channel, me), color: you?.color ?? "blue" })
  }, [shared, channel, me, you?.color])

  const place =
    where.kind === "room"
      ? `#${channel.rooms.find((r) => r.id === where.room)?.name ?? where.room}`
      : where.kind === "task"
        ? `T${where.task}`
        : where.kind === "dm"
          ? nickname(channel, where.with)
          : ""
  const prompt = where.kind === "dm" ? t("chat.doc.editor.write.to", { place }) : t("chat.doc.editor.write.in", { place })

  return (
    <div className="thread-doc is-read-only" style={{ "--place": JSON.stringify(t("chat.doc.editor.placeholder", { prompt, keys: keysHint("↩") })) } as CSSProperties}>
      {tooOld && (
        <p className="doc-old">
          {t("chat.doc.editor.too.old")}
          {account?.uiUpdate && (
            <button type="button" onClick={() => actions.applyUi()}>
              {t("chat.doc.editor.switch")}
            </button>
          )}
        </p>
      )}
      <div ref={mount} />
      {list.map(([el, key, attrs]) => createPortal(<Head channel={channel} attrs={attrs} replyTo={attrs.re !== null ? bySeq.get(attrs.re) : undefined} onUnreply={dropReply} />, el, String(key)))}
      {footList.flatMap(([el, key, attrs]) => {
        const ask = asked.get(attrs.id)
        return ask
          ? [
              createPortal(
                <Suspense fallback={<Wait />}>
                  <QuestionCard channel={channel} ask={ask} />
                </Suspense>,
                el,
                `ask-${key}`
              ),
            ]
          : []
      })}
    </div>
  )
}

export function LiveThreadDoc({ channel, where, thread }: { channel: Channel; where: Where; thread: string }) {
  const { actions } = useAct()
  const th = channel.docs?.[thread]
  const first = useRef(th)
  const [live, setLive] = useState<LiveDoc | null>(null)
  const [, bump] = useReducer((n: number) => n + 1, 0)
  const code = channel.code
  const media = useMemo<DocMedia>(
    () => ({
      putImage: (u) => actions.putDocImage(code, u),
      putFile: (u) => actions.putDocFile(code, u),
      image: (img) => actions.docImage(code, img),
      file: (f) => actions.docFile(code, f),
    }),
    [actions, code]
  )
  const me = channel.you
  const here = useRef(where)
  const sent = useMemo(() => postedBlocks(channel.messages), [channel.messages])
  const known = useRef(sent)

  useLayoutEffect(() => {
    here.current = where
    known.current = sent
  })

  useEffect(() => {
    const poster: Poster = {
      me,
      post: (text, block, reply, media, more) =>
        actions.send(code, here.current, reply?.quote ? withExcerpt(reply.quote, text) : text, { block, ...(reply ? { replyTo: reply.re } : {}), ...(media ? { media } : {}), ...more }),
      posted: (block) => known.current.has(block),
      waits: (text, block, reply, media, more) =>
        actions.holdLine?.(code, here.current, reply?.quote ? withExcerpt(reply.quote, text) : text, {
          block: { th: "", id: block },
          ...(reply ? { replyTo: reply.re } : {}),
          ...(media ? { media } : {}),
          ...(more?.uploads?.length ? { images: [...more.uploads] } : {}),
          ...(more?.held ? { held: more.held } : {}),
          ...(more?.box === undefined ? {} : { box: more.box }),
        }),
    }
    const held = holdDoc(
      `${code}\n${thread}`,
      () =>
        new LiveDoc(
          (at, on) => actions.openDoc(code, thread, at, on),
          first.current,
          (why) => announce(t("chat.doc.editor.didnt.open", { why }), "error"),
          poster,
          () => actions.findDoc(code, thread),
          code
        ),
      poster
    )
    setLive(held.live)
    const off = held.live.whenReady(bump)
    return () => {
      off()
      setLive(null)
      held.release()
    }
  }, [actions, code, thread, me])

  useEffect(() => live?.want(th), [live, th])

  const landsAt = useCallback(
    (re: number) => async (held: string | undefined) => {
      try {
        return await actions.landsAt?.(code, here.current, re, held)
      } catch (e) {
        announce(t("chat.doc.editor.not.sent", { why: e instanceof Error && e.message ? e.message : t("chat.message.not.sent") }), "error")
        throw e
      }
    },
    [actions, code]
  )

  useEffect(
    () =>
      live?.isReady
        ? letSay(
            `${code}\n${thread}`,
            (text, reply, back, files, box) =>
              live.say(
                text,
                reply ? { re: reply.re, ...(reply.quote ? { quote: reply.quote } : {}) } : null,
                (t) => back(t, files),
                files.length
                  ? () =>
                      putAll(files, media).catch((e: unknown) => {
                        announce(t("chat.doc.editor.not.sent", { why: e instanceof Error && e.message ? e.message : t("chat.doc.editor.upload.failed") }), "error")
                        throw e
                      })
                  : undefined,
                { uploads: files, box, ...(files.length && reply && reply.re <= 0 && actions.landsAt ? { target: landsAt(reply.re) } : {}) }
              ),
            () => live.takes
          )
        : undefined,
    [live, live?.isReady, code, thread, media, actions, landsAt]
  )

  return live?.isReady ? <ThreadDoc channel={channel} where={where} thread={thread} shared={live} arrival={live.arrival} media={media} /> : null
}
