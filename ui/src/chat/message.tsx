import { lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"

import { isGifReaction } from "@kiwi/core/protocol.ts"

import { BlockFilesSpots } from "~/chat/block-files-spots"
import { ShownImage } from "~/chat/feed-image"
import { withoutMediaNames } from "~/chat/doc/finished"
import { PrChip, TaskChip } from "~/chat/cards"
import { EditHere, useEditing } from "~/chat/editing"
import { quotedExcerpt } from "~/chat/quote"
import { firstLine, replyTo, useReplying } from "~/chat/reply"
import { Body } from "~/chat/body"
import { jumbo } from "~/chat/jumbo"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { ago, clock, shortClock } from "~/kit/time"
import { memberOf, type Channel, type Image, type ImageSpot, type Message, type Person } from "~/model"
import { openMessage as showMessage } from "~/live/open-message"
import { useAct } from "~/nav"
import { nickname, roleWord } from "~/names"
import { wordsPlain, wordsRaw, wrote } from "~/words"
import { withNames } from "~/chat/linked"
import { showMenu } from "~/kit/menu-open"
import { later } from "~/kit/later"
import { loadSpecCard, specCardNow } from "~/specs/card-load"
import { copyText } from "~/kit/toasts"
import { personGo } from "~/person-go"
import { Wait } from "~/kit/wait"

const Annotator = lazy(() => import("~/chat/annotator"))
const Gifs = lazy(() => import("~/chat/gif-picker"))
const Changes = lazy(() => import("~/chat/changes"))
const PermissionCard = lazy(() => import("~/chat/permission-card"))
const QuestionCard = lazy(() => import("~/chat/question-card"))
const SpecCard = later(loadSpecCard)
const BlockFilesView = later(() => import("~/chat/block-files").then((m) => m.BlockFilesView))
const Unsent = later(() => import("~/chat/not-sent").then((m) => m.Unsent))
const AskLead = later(() => import("~/chat/not-sent").then((m) => m.AskLead))

export const QUICK = ["👍", "🔥", "👀", "✅"]
const CLAMP_PX = 12 * 22

const clampDue = new Map<HTMLElement, (over: boolean, cut: number) => void>()

const isOver = (box: HTMLElement): boolean => box.isConnected && box.scrollHeight > CLAMP_PX + 44

function lineCut(box: HTMLElement): number {
  const limit = CLAMP_PX - 24
  const top = box.getBoundingClientRect().top
  const walk = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let cut = 0
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    range.selectNodeContents(node)
    for (const line of range.getClientRects()) {
      if (line.top - top >= limit) return cut || limit
      if (line.bottom - top <= limit) cut = Math.max(cut, line.bottom - top)
    }
  }
  return cut || limit
}

function clampSoon(el: HTMLElement, set: (over: boolean, cut: number) => void): void {
  const first = clampDue.size === 0
  clampDue.set(el, set)
  if (!first) return
  queueMicrotask(() => {
    const due = [...clampDue]
    clampDue.clear()
    const over = due.map(([box]) => isOver(box))
    const cuts = due.map(([box], i) => (over[i] ? lineCut(box) : 0))
    flushSync(() => due.forEach(([, apply], i) => apply(over[i] ?? false, cuts[i] ?? 0)))
  })
}

function Clamp({ on, children }: { on: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const [over, setOver] = useState(false)
  const [cut, setCut] = useState(0)
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    const el = box.current
    if (!on || !el) return
    const measured = (long: boolean, at: number) => {
      setOver(long)
      setCut(at)
    }
    clampSoon(el, measured)
    const watch = new ResizeObserver(() => {
      const now = isOver(el)
      measured(now, now ? lineCut(el) : 0)
    })
    for (const child of el.children) watch.observe(child)
    watch.observe(el)
    return () => watch.disconnect()
  }, [on])
  if (!on) return <>{children}</>
  return (
    <>
      <div ref={box} className={cx("msg-clamp", over && !open && "is-clamped")} style={over && !open && cut > 0 ? ({ "--cut": `${Math.round(cut)}px` } as CSSProperties) : undefined}>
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

export function Reacts({ channel, m }: { channel: Channel; m: Message }) {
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

export function MessageImages({ code, images, open }: { code: string; images: readonly (Image | ImageSpot)[]; open: (url: string, alt: string) => void }) {
  return <div className="msg-images">{images.map((img) => ("spot" in img ? <Spot key={img.spot} code={code} img={img} /> : <ShownImage key={img.url} image={img} open={open} />))}</div>
}

function Quote({ quoted, who, names, excerpt, onClick }: { quoted: Message; who: string; names: ReadonlyMap<string, string>; excerpt: string | null; onClick?: () => void }) {
  const line = useMemo(() => withNames(wordsRaw(quoted.text), names, firstLine), [quoted.text, names])
  if (excerpt)
    return (
      <button type="button" className="msg-quote is-excerpt" onClick={onClick} aria-label={t("chat.message.quoting", { who, excerpt: excerpt.slice(0, 80) })}>
        <span className="msg-quote-who">{who}</span>
        <span className="msg-quote-text">{excerpt}</span>
      </button>
    )
  return (
    <button type="button" className="msg-quote" onClick={onClick} aria-label={t("chat.message.replying", { who, line: line.slice(0, 80) })}>
      <Icon name="reply" size={12} />
      <span className="msg-quote-who">{who}</span>
      <span className="msg-quote-text">{line || (quoted.images?.length ? t("chat.message.an.image") : "…")}</span>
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
}

const face = (p: Person | undefined): string => (p ? [p.kind, p.harness, p.presence, p.color, p.autoColor, p.role, p.runs].join("\n") : "")

const chip = (c: Channel, id: number | undefined): string => {
  const t = id === undefined ? undefined : c.tasks.find((t) => t.id === id)
  return t ? [t.status, wordsRaw(t.title), t.owner, t.pr?.number].join("\n") : ""
}

export function sameRow(a: RowProps, b: RowProps): boolean {
  if (a.m !== b.m || a.compact !== b.compact || a.names !== b.names || a.tasks !== b.tasks || a.inThread !== b.inThread || a.quote !== b.quote || a.onQuote !== b.onQuote) return false
  const x = a.channel
  const y = b.channel
  if (x === y) return true
  const { from, ask, task } = b.m
  return (
    x.code === y.code &&
    x.you === y.you &&
    face(memberOf(x, from)) === face(memberOf(y, from)) &&
    (ask === undefined || x.asks.find((k) => k.id === ask) === y.asks.find((k) => k.id === ask)) &&
    chip(x, task) === chip(y, task)
  )
}

export const MessageRow = memo(function MessageRow({ channel, m, compact, names, tasks, inThread, quote, onQuote, older }: RowProps) {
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
  const quoting = !!replying && m.where.kind !== "theirs"
  const who = memberOf(channel, m.from)
  const at = useContext(EditHere)
  const editing = useEditing(channel.code, m.seq, at)
  const ask = m.ask ? channel.asks.find((a) => a.id === m.ask) : undefined
  const spec = channel.specs?.find((s) => s.ask === m.seq)
  const [SpecView] = useState(() => specCardNow() ?? SpecCard)
  const cited = useMemo(() => (typeof quote === "object" ? quotedExcerpt(m, quote) : null), [m, quote])
  const said = cited ? cited.rest : wordsRaw(m.text)
  const body = m.docMedia ? withoutMediaNames(said, m.docMedia) : said
  const big = !m.images && !m.docMedia && !m.deleted && jumbo(body)
  const threaded = !inThread && !older && !spec && m.onSpec === undefined && (m.where.kind === "room" || m.where.kind === "dm")
  const openThread = () => go({ to: "panel", panel: { kind: "thread", seq: m.inThread ?? m.seq } })
  const onSpec = inThread || older ? undefined : m.onSpec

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
    if (m.pending || m.failed !== undefined || m.leftOut || m.fromDoc || m.deleted || editing) return
    const target = e.target
    const reply = replying && quoting ? () => replying.set(replyTo(m)) : null
    showMenu(e, t("chat.message.menu"), (x) => x.messageGroups({ channel, go }, m, target, { openImage, reply, thread: threaded ? openThread : null, at }))
  }

  const chip = m.task !== undefined && <TaskChip channel={channel} id={m.task} />
  const replies = m.thread && threaded && (
    <button type="button" className="msg-thread" onClick={openThread}>
      <span className="msg-thread-n">{t("chat.message.thread.replies", { count: m.thread.replies })}</span>
      <span className="dim">
        {m.thread.people.map((p) => nickname(channel, p)).join(", ")} · {ago(m.thread.last)}
      </span>
    </button>
  )
  const foot = chip && replies && !(spec && !inThread) && !m.prs?.length && ask?.kind !== "permission" && ask?.kind !== "question" && !m.reactions?.length

  return (
    <article
      onContextMenu={onMenu}
      className={cx(
        "msg",
        compact && "is-compact",
        m.from === channel.you && "is-mine",
        m.mentionsYou && "is-for-you",
        big && "is-jumbo",
        m.pending && "is-pending",
        m.failed !== undefined && "is-failed",
        m.leftOut && "is-left-out"
      )}
      data-seq={m.seq}
      aria-label={`${nickname(channel, m.from)}, ${clock(m.at)}`}
    >
      <div className="msg-gutter">
        {compact ? (
          <time className="msg-time-hover" dateTime={new Date(m.at).toISOString()} title={clock(m.at)}>
            {shortClock(m.at)}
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
            {big ? (
              <p className="msg-text">{body.trim()}</p>
            ) : (
              body && <Body text={wrote(body)} seq={m.seq} at={m.at} names={names} tasks={tasks} onImage={openImage} onMessage={openMessage} hug={m.from === channel.you} />
            )}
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
        {m.failed !== undefined && (
          <Suspense fallback={null}>
            <Unsent channel={channel} m={m} />
          </Suspense>
        )}
        {onSpec !== undefined && (
          <button type="button" className="msg-on-spec" onClick={() => go({ to: "spec", ask: onSpec, part: "spec" })}>
            {t("chat.message.on.spec")}
          </button>
        )}
        {foot ? (
          <div className="msg-foot">
            {chip}
            {replies}
          </div>
        ) : (
          chip
        )}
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
        {!foot && replies}
        {(m.receipt || m.sign) && (
          <p className="msg-receipt" aria-live="polite">
            {m.sign?.gone && <span className="tone-decide">{m.sign.gone}</span>}
            {m.sign?.gone && m.receipt && " · "}
            {m.receipt}
            {m.sign?.ask && (
              <Suspense fallback={null}>
                <AskLead channel={channel} m={m} ask={m.sign.ask} />
              </Suspense>
            )}
          </p>
        )}
      </div>
      {!m.pending && m.failed === undefined && !m.leftOut && !m.fromDoc && !m.deleted && !editing && (
        <div className="msg-tools" role="toolbar" aria-label={t("chat.message.actions")}>
          {m.where.kind !== "theirs" &&
            QUICK.map((e) => (
              <button key={e} type="button" className="msg-tool" aria-label={t("chat.message.react", { emoji: e })} onClick={() => actions.react(channel.code, m.seq, e)}>
                {e}
              </button>
            ))}
          {m.where.kind !== "theirs" && !older && (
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
              channel.people.find((p) => p.you)?.readOnly || m.where.kind === "theirs"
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
