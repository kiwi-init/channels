import "~/i18n/en/chat-message"
import { lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"

import { isGifReaction } from "@kiwi/core/protocol-checks.ts"

import { BlockFilesSpots } from "~/chat/block-files-spots"
import { ShownImage } from "~/chat/feed-image"
import { withoutMediaNames } from "~/chat/doc/finished"
import { PrChip, TaskChip } from "~/chat/cards"
import { earlierAnswer } from "~/chat/earlier"
import { EditHere, undoHeld, useEditing, useHeldDelete } from "~/chat/editing"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { FlatFeed, opensThread } from "~/chat/flat"
import { quotedExcerpt } from "~/chat/quote"
import { preview, replyTo, useReplying } from "~/chat/reply"
import { Body } from "~/chat/body"
import type { Key } from "~/i18n/en"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { ago, clock } from "~/kit/time"
import { memberOf, type Channel, type Image, type ImageSpot, type Message, type Person, type Sign } from "~/model"
import { openMessage as showMessage } from "~/live/open-message"
import { limitWords } from "~/live/refused"
import { useAct } from "~/nav"
import { nickname, roleWord } from "~/names"
import { wordsPlain, wordsRaw, wrote } from "~/words"
import { withNames } from "~/chat/linked"
import { showMenu } from "~/kit/menu-open"
import { later } from "~/kit/later"
import { loadSpecCard, specCardNow } from "~/specs/card-load"
import { copyText } from "~/kit/toasts"
import { personGo } from "~/person-go"
import { SENT } from "~/sent"
import { Wait } from "~/kit/wait"

const Annotator = lazy(() => import("~/chat/annotator"))
const Gifs = lazy(() => import("~/chat/gif-picker"))
const LocalNote = lazy(() => import("~/chat/local-note").then((m) => ({ default: m.LocalNote })))
const Changes = lazy(() => import("~/chat/changes"))
const PermissionCard = lazy(() => import("~/chat/permission-card"))
const QuestionCard = lazy(() => import("~/chat/question-card"))
const SpecCard = later(loadSpecCard)
const BlockFilesView = later(() => import("~/chat/block-files").then((m) => m.BlockFilesView))

const QUICK = ["👍", "🔥", "👀", "✅"]
const CLAMP_PX = 12 * 22

const isOver = (el: HTMLElement): boolean => el.scrollHeight > CLAMP_PX + 44

const clampDue = new Map<HTMLElement, (over: boolean) => void>()

function clampSoon(el: HTMLElement, set: (over: boolean) => void): void {
  const first = clampDue.size === 0
  clampDue.set(el, set)
  if (!first) return
  queueMicrotask(() => {
    if (!clampDue.size) return
    const due = [...clampDue]
    clampDue.clear()
    const over = due.map(([box]) => box.isConnected && isOver(box))
    flushSync(() => due.forEach(([, apply], i) => apply(over[i] ?? false)))
  })
}

function Clamp({ on, children }: { on: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [over, setOver] = useState(false)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = box.current
    if (!on || !el) return
    const check = () => clampSoon(el, setOver)
    check()
    const observed = new WeakSet<Element>()
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => setOver(isOver(el)))
    const observeChildren = () => {
      if (!watch) return
      for (const child of el.children) {
        if (observed.has(child)) continue
        observed.add(child)
        watch.observe(child)
      }
    }
    watch?.observe(el)
    observeChildren()
    const mutate =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            observeChildren()
            check()
          })
    mutate?.observe(el, { childList: true, subtree: true })
    return () => {
      clampDue.delete(el)
      watch?.disconnect()
      mutate?.disconnect()
    }
  }, [on])
  if (!on) return <>{children}</>
  return (
    <>
      <div ref={box} className={cx("msg-clamp", over && !open && "is-clamped")}>
        {children}
      </div>
      {over && (
        <button type="button" className="msg-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t("chat.message.show.less") : t("chat.message.show.more")}
        </button>
      )}
    </>
  )
}

function Spot({ code, img }: { code: string; img: ImageSpot }) {
  const { actions } = useAct()
  const at = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const el = at.current
    if (img.state !== "waiting" || !el) return
    if (typeof IntersectionObserver === "undefined") return void actions.loadImage(code, img.spot)
    const watch = new IntersectionObserver(
      (seen) => {
        if (!seen.some((e) => e.isIntersecting)) return
        watch.disconnect()
        actions.loadImage(code, img.spot)
      },
      { rootMargin: "400px 0px" }
    )
    watch.observe(el)
    return () => watch.disconnect()
  }, [actions, code, img.spot, img.state])
  if (img.state === "failed")
    return (
      <button type="button" className="msg-image-spot is-failed" title={img.alt} onClick={() => actions.loadImage(code, img.spot)}>
        {t("chat.message.image.failed")}
      </button>
    )
  return (
    <span ref={at} className="msg-image-spot" title={img.alt} role="status">
      {img.state === "gone" ? t("chat.message.image.gone") : t("chat.message.image.loading")}
    </span>
  )
}

function Reacts({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  if (!m.reactions?.length) return null
  return (
    <div className="reacts">
      {m.reactions.map((r) =>
        isGifReaction(r.emoji) ? (
          <Suspense key={r.emoji} fallback={null}>
            <Gifs channel={channel} m={m} r={r} />
          </Suspense>
        ) : (
          <button
            key={r.emoji}
            type="button"
            className={cx("react", r.by.includes(channel.you) && "is-mine")}
            title={r.by.map((b) => nickname(channel, b)).join(", ")}
            aria-pressed={r.by.includes(channel.you)}
            disabled={m.where.kind === "theirs"}
            onClick={() => actions.react(channel.code, m.seq, r.emoji)}
          >
            {r.emoji} <span className="num">{r.by.length}</span>
          </button>
        )
      )}
    </div>
  )
}

const notSent = (channel: Channel, why: string): Key => (limitWords(why) ? "chat.message.not.sent.limit" : channel.connection !== "live" ? "chat.message.not.sent.offline" : "chat.message.not.sent")

function Unsent({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  if (m.preparing)
    return (
      <p className="msg-failed is-preparing" role="status">
        {t("chat.message.preparing")}
      </p>
    )
  if (m.failed === undefined) return null
  return (
    <p className="msg-failed" role="status" title={m.failed}>
      {t(m.lostImages ? "chat.message.attachments.lost" : m.unsure ? "chat.message.not.confirmed" : notSent(channel, m.failed))}
      {(!m.lostImages || (m.lostImages === "choice" && !!wordsRaw(m.text).trim())) && (
        <button type="button" className="msg-failed-act" onClick={() => actions.retry(channel.code, m.seq)}>
          {t(m.lostImages ? "chat.message.send.without" : "chat.message.retry")}
        </button>
      )}
      <button type="button" className="msg-failed-act" onClick={() => actions.discard(channel.code, m.seq)}>
        {t(m.lostImages ? "chat.message.remove" : m.block !== undefined ? "chat.message.back.to.draft" : "chat.message.delete")}
      </button>
    </p>
  )
}

function AskLead({ channel, m, ask }: { channel: Channel; m: Message; ask: NonNullable<Sign["ask"]> }) {
  const { actions } = useAct()
  return (
    <button
      type="button"
      className="msg-receipt-act"
      onClick={() => actions.send(channel.code, m.where, `@${ask.to} ${ask.about} ${SENT.busyAsk}`, { replyTo: m.seq, ...(m.inThread === undefined ? {} : { inThread: m.inThread }) })}
    >
      {t("chat.message.ask.lead", { name: ask.name })}
    </button>
  )
}

function MessageImages({ code, images, open }: { code: string; images: readonly (Image | ImageSpot)[]; open: (url: string, alt: string) => void }) {
  return <div className="msg-images">{images.map((img) => ("spot" in img ? <Spot key={img.spot} code={code} img={img} /> : <ShownImage key={img.url} image={img} open={open} />))}</div>
}

function Quote({ quoted, who, names, excerpt, onClick }: { quoted: Message; who: string; names: ReadonlyMap<string, string>; excerpt: string | null; onClick?: () => void }) {
  const line = useMemo(() => withNames(wordsRaw(quoted.text), names, preview), [quoted.text, names])
  if (excerpt)
    return (
      <button type="button" className="msg-quote is-excerpt" onClick={onClick} aria-label={t("chat.message.quoting", { who, excerpt: excerpt.slice(0, 80) })}>
        <span className="msg-quote-who">{who}</span> <span className="msg-quote-text">{excerpt}</span>
      </button>
    )
  return (
    <button type="button" className="msg-quote" onClick={onClick} aria-label={t("chat.message.replying", { who, line: line.slice(0, 80) })}>
      <Icon name="reply" size={12} />
      <span className="msg-quote-who">{who}</span> <span className="msg-quote-text">{line || (quoted.images?.length ? t("chat.message.an.image") : "…")}</span>
    </button>
  )
}

interface RowProps {
  channel: Channel
  m: Message
  compact: boolean
  names: ReadonlyMap<string, string>
  tasks: ReadonlySet<number>
  inThread?: boolean
  quote?: Message | number
  onQuote?: (seq: number, quoted?: boolean) => void
  older?: boolean
  replyNext?: boolean
  apart?: boolean
}

const face = (p: Person | undefined): string => (p ? [p.kind, p.harness, p.presence, p.color, p.autoColor, p.role, p.runs].join("\n") : "")

const chip = (c: Channel, id: number | undefined): string => {
  const t = id === undefined ? undefined : c.tasks.find((t) => t.id === id)
  return t ? [t.status, wordsRaw(t.title), t.owner, t.cancelled ? "1" : "", t.pr?.number, t.pr?.state, t.pr?.checks].join("\n") : ""
}

const readOnly = (c: Channel): boolean => !!c.people.find((p) => p.you)?.readOnly

const sameAsk = (x: Channel, y: Channel, id: string | undefined): boolean => {
  if (id === undefined) return true
  const a = x.asks.find((k) => k.id === id)
  const b = y.asks.find((k) => k.id === id)
  if (a !== b) return false
  if (a?.kind !== "question" || a.answer || a.closed) return true
  const ea = earlierAnswer(x, a)
  const eb = earlierAnswer(y, a)
  return ea?.at === eb?.at && ea?.chose === eb?.chose && ea?.text === eb?.text
}

export function sameRow(a: RowProps, b: RowProps): boolean {
  if (
    a.m !== b.m ||
    a.compact !== b.compact ||
    a.names !== b.names ||
    a.tasks !== b.tasks ||
    a.inThread !== b.inThread ||
    a.quote !== b.quote ||
    a.onQuote !== b.onQuote ||
    a.older !== b.older ||
    a.replyNext !== b.replyNext ||
    a.apart !== b.apart
  )
    return false
  const x = a.channel
  const y = b.channel
  if (x === y) return true
  const { seq, from, ask, task } = b.m
  return (
    x.code === y.code &&
    x.you === y.you &&
    x.connection === y.connection &&
    readOnly(x) === readOnly(y) &&
    face(memberOf(x, from)) === face(memberOf(y, from)) &&
    x.specs?.find((s) => s.ask === seq) === y.specs?.find((s) => s.ask === seq) &&
    sameAsk(x, y, ask) &&
    chip(x, task) === chip(y, task)
  )
}

export const MessageRow = memo(function MessageRow({ channel, m, compact, names, tasks, inThread, quote, onQuote, older, replyNext, apart }: RowProps) {
  const { actions, go } = useAct()
  const replying = useReplying()
  const [image, setImage] = useState<{ url: string; alt: string } | null>(null)
  const openImage = useCallback((url: string, alt: string) => setImage({ url, alt }), [])
  const openMessage = useCallback(
    (seq: number) => {
      if (onQuote) return onQuote(seq)
      showMessage(channel.code, seq)
    },
    [onQuote, channel.code]
  )
  const quoting = !!replying && m.where.kind !== "theirs" && !apart
  const who = memberOf(channel, m.from)
  const at = useContext(EditHere)
  const editing = useEditing(channel.code, m.seq, at)
  const leaving = useHeldDelete(channel.code, m.seq)
  const ask = m.ask ? channel.asks.find((a) => a.id === m.ask) : undefined
  const spec = channel.specs?.find((s) => s.ask === m.seq)
  const [SpecView] = useState(() => specCardNow() ?? SpecCard)
  const cited = useMemo(() => (typeof quote === "object" ? quotedExcerpt(m, quote) : null), [m, quote])
  const said = cited ? cited.rest : wordsRaw(m.text)
  const body = m.docMedia ? withoutMediaNames(said, m.docMedia) : said
  const flat = useContext(FlatFeed)
  const threaded = opensThread(m, { flat, inThread: !!inThread, older: !!older, spec: !!spec })
  const openThread = () => go({ to: "panel", panel: { kind: "thread", seq: m.inThread ?? m.seq } })

  if (m.system)
    return (
      <p className={cx("sys", m.leftOut && "is-left-out")} data-seq={m.seq}>
        <span className="sys-line" />
        <span className="sys-text">{wordsPlain(m.text, names)}</span>
        <time>{clock(m.at)}</time>
        {m.leftOut && <span className="left-out-why">{m.leftOut}</span>}
      </p>
    )

  const onMenu = (e: MouseEvent<HTMLElement>) => {
    if (m.pending || m.local || m.failed !== undefined || m.leftOut || m.fromDoc || m.deleted || editing) return
    const target = e.target
    const reply = replying && quoting ? () => replying.set(replyTo(m)) : null
    showMenu(e, t("chat.message.menu"), (x) => x.messageGroups({ channel, go }, m, target, { openImage, reply, thread: threaded ? openThread : null, at }))
  }

  return (
    <article
      onContextMenu={onMenu}
      className={cx(
        "msg",
        compact && "is-compact",
        m.from === channel.you && "is-mine",
        m.mentionsYou && "is-for-you",
        m.pending && "is-pending",
        m.failed !== undefined && "is-failed",
        m.leftOut && "is-left-out",
        leaving && "is-leaving"
      )}
      data-seq={m.seq}
      aria-label={`${nickname(channel, m.from)}, ${clock(m.at)}`}
    >
      <div className="msg-gutter">
        {compact ? (
          <time className="msg-time-hover" dateTime={new Date(m.at).toISOString()}>
            {clock(m.at)}
          </time>
        ) : (
          <Avatar person={who} />
        )}
      </div>
      <div className="msg-body">
        {!compact && (
          <p className="msg-head">
            <button
              type="button"
              className="msg-name"
              title={who?.role && who.role.toLowerCase() !== nickname(channel, m.from).toLowerCase() ? roleWord(who.role) : undefined}
              onClick={() => go(personGo(channel, m.from))}
              onContextMenu={(e) => who && showMenu(e, nickname(channel, m.from), (x) => [x.personItems({ channel, go }, who)])}
            >
              {nickname(channel, m.from)}
            </button>
            {m.said && <span className={cx("msg-said", `is-${m.said.tone}`)}>{m.said.text}</span>}
            <time className="msg-time" dateTime={new Date(m.at).toISOString()}>
              {clock(m.at)}
            </time>
            {m.edited !== undefined && (
              <span className="msg-edited" title={t("chat.message.edited.at", { time: clock(m.edited) })}>
                {t("chat.message.edited")}
              </span>
            )}
          </p>
        )}
        {typeof quote === "object" && (
          <Quote quoted={quote} who={nickname(channel, quote.from)} names={names} excerpt={cited?.excerpt ?? null} onClick={onQuote ? () => onQuote(quote.seq, true) : undefined} />
        )}
        {m.deleted ? (
          <p className="msg-deleted">{t("chat.message.deleted")}</p>
        ) : editing ? (
          <Suspense fallback={null}>
            <Changes kind="editor" channel={channel} m={m} />
          </Suspense>
        ) : (
          <Clamp on={who?.kind === "agent" && !inThread}>
            {body && <Body text={wrote(body)} seq={m.seq} at={m.at} names={names} tasks={tasks} onImage={openImage} onMessage={openMessage} hug={m.from === channel.you} />}
          </Clamp>
        )}
        {compact && m.edited !== undefined && !editing && (
          <span className="msg-edited" title={t("chat.message.edited.at", { time: clock(m.edited) })}>
            {t("chat.message.edited")}
          </span>
        )}
        {m.images && <MessageImages code={channel.code} images={m.images} open={openImage} />}
        {m.docMedia && (
          <Suspense fallback={<BlockFilesSpots media={m.docMedia} />}>
            <BlockFilesView code={channel.code} media={m.docMedia} open={openImage} />
          </Suspense>
        )}
        {m.leftOut && <p className="msg-left-out left-out-why">{m.leftOut}</p>}
        <Unsent channel={channel} m={m} />
        {m.local && (
          <Suspense fallback={null}>
            <LocalNote key={m.local.copy.state} channel={channel} at={m.at} local={m.local} />
          </Suspense>
        )}
        {m.task !== undefined && <TaskChip channel={channel} id={m.task} />}
        {spec && !inThread && (
          <Suspense fallback={<Wait />}>
            <SpecView channel={channel} spec={spec} />
          </Suspense>
        )}
        {m.prs?.map((pr) => (
          <PrChip key={pr.url} pr={pr} />
        ))}
        {ask?.kind === "permission" && (
          <Suspense fallback={<Wait />}>
            <PermissionCard channel={channel} ask={ask} />
          </Suspense>
        )}
        {ask?.kind === "question" && (
          <Suspense fallback={<Wait />}>
            <QuestionCard channel={channel} ask={ask} />
          </Suspense>
        )}
        <Reacts channel={channel} m={m} />
        {m.thread && threaded && !replyNext && (
          <button type="button" className="msg-thread" onClick={openThread}>
            <span className="msg-thread-n">{t("chat.message.thread.replies", { count: m.thread.replies })}</span>
            <span className="dim">
              {m.thread.people.map((p) => nickname(channel, p)).join(", ")} · {ago(m.thread.last)}
            </span>
          </button>
        )}
        {(m.receipt || m.sign) && (
          <p className="msg-receipt" aria-live="polite">
            {m.sign?.gone && <span className="tone-decide">{m.sign.gone}</span>}
            {m.sign?.gone && m.receipt && " · "}
            {m.receipt}
            {m.sign?.ask && <AskLead channel={channel} m={m} ask={m.sign.ask} />}
          </p>
        )}
      </div>
      {leaving && (
        <div className="msg-leaving" role="status">
          <span className="msg-leaving-fill" style={{ animationDuration: `${UNDO_HOLD_MS}ms` }} aria-hidden="true" />
          <span className="msg-leaving-text">{t("chat.message.deleted.held")}</span>
          <button
            type="button"
            className="msg-leaving-undo"
            onClick={() => {
              haptic("alignment")
              undoHeld()
            }}
          >
            {t("chat.message.deleted.undo")}
          </button>
        </div>
      )}
      {!m.pending && m.failed === undefined && !m.leftOut && !m.fromDoc && !m.deleted && !editing && !leaving && (
        <div className="msg-tools" role="toolbar" aria-label={t("chat.message.actions")}>
          {!m.local &&
            m.where.kind !== "theirs" &&
            QUICK.map((e) => (
              <button key={e} type="button" className="msg-tool" aria-label={t("chat.message.react", { emoji: e })} onClick={() => actions.react(channel.code, m.seq, e)}>
                {e}
              </button>
            ))}
          {!m.local && m.where.kind !== "theirs" && !older && (
            <Suspense fallback={null}>
              <Gifs channel={channel} m={m} />
            </Suspense>
          )}
          {m.canChange && (
            <Suspense fallback={null}>
              <Changes kind="tools" channel={channel} m={m} />
            </Suspense>
          )}
          {replying && quoting && (
            <button type="button" className="msg-tool" aria-label={t("chat.message.reply")} title={t("chat.message.reply")} onClick={() => replying.set(replyTo(m))}>
              <Icon name="reply" size={14} />
            </button>
          )}
          {threaded && (
            <button type="button" className="msg-tool" aria-label={t("chat.message.reply.thread")} title={t("chat.message.reply.thread")} onClick={openThread}>
              <Icon name="thread" size={14} />
            </button>
          )}
          <button type="button" className="msg-tool" aria-label={t("chat.message.copy.text")} title={t("chat.message.copy.text")} onClick={() => copyText(wordsRaw(m.text))}>
            <Icon name="copy" size={14} />
          </button>
        </div>
      )}
      {image && (
        <Suspense fallback={null}>
          <Annotator
            image={image}
            sender={nickname(channel, m.from)}
            face={who}
            at={m.at}
            onSend={
              channel.people.find((p) => p.you)?.readOnly || m.where.kind === "theirs" || apart
                ? undefined
                : (note, upload) => actions.send(channel.code, m.where, note || upload.name, { replyTo: m.seq, ...(m.inThread !== undefined ? { inThread: m.inThread } : {}), images: [upload] })
            }
            onClose={() => setImage(null)}
          />
        </Suspense>
      )}
    </article>
  )
}, sameRow)
