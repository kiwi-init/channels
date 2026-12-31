import "~/i18n/en/chat-box"
import "~/i18n/en/chat-message"
import { lazy, type KeyboardEvent, type ReactNode, Suspense, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react"

import { IMAGE_TYPES, useAttach } from "~/chat/attach"
import { matchCommands, parseCommand } from "~/chat/commands"
import { useCommands } from "~/chat/use-commands"
import { EditHere, startEditing } from "~/chat/editing"
import { goesStraight, lastOwn } from "~/chat/compose-edit"
import { openMessage } from "~/live/open-message"
import { withExcerpt } from "~/chat/quote"
import { sayerFor } from "~/chat/doc/sayer"
import { authorShown, justChosen, numberNow, preview, resolved, savedReply, useReplying } from "~/chat/reply"
import { attached, boxWaits, chooseReply, composerKey, drafts, edited, giveBack, repliesTo, replyBack, tooLong, useGivenBack, useRestored, type Loan } from "~/chat/drafts"
import { composing, sendsOn, sendTitle } from "~/chat/send-keys"
import { dropLine, STASH_SHOT, stashText } from "~/chat/stash"
import { DRAFT_ROW, type Row, rowsOf, useRows } from "~/chat/stash-rows"
import { leadDirect, LEAD_CHAT } from "~/v2/one-place"
import { t } from "~/i18n/i18n"
import { useLookup } from "~/kit/lookup"
import { tr } from "~/i18n/rich"
import { cx } from "~/kit/bits"
import { onTouch } from "~/kit/touch"
import { Icon } from "~/kit/icons"
import { openMenu } from "~/kit/menu-open"
import type { Channel, Upload, Where } from "~/model"
import { claimFocus, sameWhere, useActions, useToast } from "~/nav"
import { nickname } from "~/names"
import { withNames } from "~/chat/linked"
import { listId, useSuggest } from "~/chat/suggest"
import { wordsRaw } from "~/words"
import { keysHint } from "~/kit/keys"
import { forgetUndo } from "~/kit/undo"

const Gifs = lazy(() => import("~/chat/gif-picker"))
const StashList = lazy(() => import("~/chat/stash-list"))
const Suggestions = lazy(() => import("~/chat/suggestions").then((m) => ({ default: m.Suggestions })))
const DropHint = lazy(() => import("~/chat/attached").then((m) => ({ default: m.DropHint })))
const AttachedFiles = lazy(() => import("~/chat/attached").then((m) => ({ default: m.AttachedFiles })))

type Cue = { key: string; back: boolean; left: number; lost?: number }

export interface Draft {
  text: string
  lend: () => Loan
}

type ComposerProps = { channel: Channel; where: Where; placeholder: string; inThread?: number; doc?: string | null; deck?: ((draft: Draft) => ReactNode) | undefined }

export function Composer(props: ComposerProps) {
  return <ComposerIn key={composerKey(props.channel.code, props.where, props.inThread)} {...props} />
}

function ComposerIn({ channel, where, placeholder, inThread, doc, deck }: ComposerProps) {
  const actions = useActions()
  const toast = useToast()
  const replying = useReplying()
  const quoting = replying?.quoting ?? null
  const replyTo = quoting?.kind === "message" ? quoting.to : null
  const reached = useMemo(() => {
    if (!replyTo) return null
    const number = numberNow(channel.code, replyTo, actions.numberOf)
    return { number, at: resolved(channel.messages, number, where) }
  }, [channel.code, channel.messages, replyTo, where, actions.numberOf])
  const target = reached?.at
  const answering = target?.state === "here" ? target.m : undefined
  const excerpt = target?.state === "deleted" || target?.state === "elsewhere" ? null : (quoting?.excerpt ?? null)
  const author = replyTo && target ? authorShown(target, replyTo) : undefined
  const answersWhom = reached && (author === undefined ? `#${reached.number}` : nickname(channel, author))
  const key = composerKey(channel.code, where, inThread)
  const posts = !channel.people.find((p) => p.you)?.readOnly
  const [text, setText] = useState(() => drafts.get(key) ?? "")
  const area = useRef<HTMLTextAreaElement>(null)
  const s = useSuggest({ channel, id: key, text, area, onText: (value, at) => update(value, at) })
  const moved = s.moved
  const saved = quoting ? undefined : replyBack(key)
  const answered = replyTo?.seq ?? saved ?? inThread
  const { busy, look, cancel } = useLookup<true>(`${key}:${answered}`)
  const box = useRef<HTMLDivElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [files, setFilesNow] = useState<Upload[]>(() => attached.get(key) ?? [])
  const setFiles = (next: Upload[] | ((now: Upload[]) => Upload[])) => {
    setFilesNow((now) => {
      const list = typeof next === "function" ? next(now) : next
      if (list.length) attached.set(key, list)
      else attached.delete(key)
      edited(key)
      return list
    })
  }
  const back = useGivenBack(key)
  const seenBack = useRef(back)
  useEffect(() => {
    if (back === seenBack.current) return
    seenBack.current = back
    const got = drafts.get(key) ?? ""
    setText(got)
    moved(got.length)
    setFilesNow(attached.get(key) ?? [])
    if (got) area.current?.focus()
  }, [back, key, moved])
  const showReply = useEffectEvent(() => {
    const chosen = quoting ? null : savedReply(key)
    if (chosen) replying?.set(chosen)
  })
  useEffect(() => showReply(), [back, key])
  const restored = useRestored()
  const [seenRestored, setSeenRestored] = useState(restored)
  if (seenRestored !== restored) {
    setSeenRestored(restored)
    const kept = files.length ? undefined : attached.get(key)
    if (kept) setFilesNow(kept)
    const words = text ? undefined : drafts.get(key)
    if (words) setText(words)
  }
  const direct = inThread === undefined && sameWhere(where, LEAD_CHAT) ? leadDirect(channel) : null
  const older = direct && composerKey(channel.code, direct)
  const stash = useRows(key, older)
  const newest = stash.list.find((row) => row.from === key)
  const [cueOf, setCue] = useState<Cue | null>(() => (STASH_SHOT === "stash" ? { key, back: false, left: stash.list.length } : null))
  const cue = cueOf?.key === key ? cueOf : null
  const [listOf, setListOf] = useState<string | null>(() => (STASH_SHOT === "stash-open" ? key : null))
  const listOpen = listOf === key && stash.list.length > 0
  const plus = useRef<HTMLButtonElement>(null)
  const [gifsOpen, setGifsOpen] = useState(false)
  const [gifsReady, setGifsReady] = useState(false)
  const closeGifs = useCallback(() => setGifsOpen(false), [])
  const addMenu = () => {
    if (gifsOpen) return setGifsOpen(false)
    const at = plus.current?.getBoundingClientRect()
    if (!at) return
    const image = { label: t("chat.composer.image"), run: () => picker.current?.click() }
    const gif = { label: "GIF", run: () => setGifsOpen(true) }
    openMenu.set({ x: at.left, y: at.top, label: t("chat.composer.add.to.message"), groups: [gifsReady ? [image, gif] : [image]], above: true })
  }

  const sized = useRef<string | null>(null)
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    const was = sized.current
    sized.current = text
    if (was !== null && text.length > was.length && text.startsWith(was)) {
      if (el.scrollHeight > el.clientHeight) el.style.height = `${el.scrollHeight}px`
      return
    }
    el.style.height = "0px"
    el.style.height = `${el.scrollHeight}px`
  }, [text])

  useEffect(() => {
    if (justChosen(quoting) || (inThread !== undefined && !onTouch())) area.current?.focus()
  }, [quoting, inThread])

  useEffect(() => {
    const el = area.current
    if (!el || !claimFocus(channel.code, where, inThread === undefined && posts)) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    moved(el.value.length)
  }, [channel.code, where, inThread, posts, moved])

  const measure = useCallback(() => {
    const el = box.current
    el?.parentElement?.style.setProperty("--compose-h", `${el.offsetHeight}px`)
  }, [])
  useLayoutEffect(measure)
  useLayoutEffect(() => {
    const el = box.current
    const host = el?.parentElement
    if (!el || !host) return
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    watch.observe(host)
    return () => {
      watch.disconnect()
      host.style.removeProperty("--compose-h")
    }
  }, [measure])

  const commands = useCommands(channel, inThread !== undefined)
  const listed = s.quiet ? [] : matchCommands(commands, text)
  const running = files.length ? null : parseCommand(commands, text)
  const options = s.count || listed.length
  const list = listId(s) ?? (listed.length > 0 ? `${key}-commands` : undefined)

  function update(value: string, at = value.length) {
    if (busy) return
    setText(value)
    s.moved(at)
    drafts.set(key, value)
    edited(key)
  }
  const lend = (): Loan => {
    drafts.set(key, text)
    const loan = drafts.lend(key)
    update("")
    return {
      gone: loan.gone,
      back: () => {
        if (!loan.back()) return false
        giveBack(key, text, [], stashText)
        return true
      },
    }
  }
  const { attach, paste, reading, dropping, dropZone } = useAttach({
    files,
    setFiles,
    zone: form,
    toast,
    anyFile: !!doc,
    locked: busy,
    onReading: () => boxWaits(key, true),
  })
  const queued = useRef<string | null>(null)
  const at = useContext(EditHere)
  const send = (value = text) => {
    if (busy) return
    if (running && value === text) {
      running.command.run(running.args)
      setCue(null)
      update("")
      forgetUndo(area.current)
      return
    }
    if (reading > 0) {
      queued.current = value
      return
    }
    const body = value.trim()
    if (!body && !files.length) return
    const said = s.sent(body)
    const sent = excerpt ? withExcerpt(excerpt, said) : said
    const long = tooLong(sent)
    if (long) {
      toast(long, "error")
      return
    }
    const answers = replyTo ? (answering ?? "unseen") : quoting || repliesTo(key, null) ? null : "unseen"
    const sayer = () => (goesStraight(channel.direct, where, files) ? null : sayerFor(channel.code, doc, answers))
    const had = sayer()
    const back = (t: string, f: readonly Upload[]) => {
      if (giveBack(key, t, f, stashText) === "stash") setCue({ key, back: false, left: 0, lost: f.length })
      else if (quoting) chooseReply(key, quoting)
    }
    const go = () => {
      boxWaits(key, false)
      const say = sayer()
      if (had && !say) return toast(t("chat.composer.doc.closed"), "error")
      const opts = {
        ...(inThread !== undefined ? { inThread } : {}),
        ...(replyTo ? { replyTo: replyTo.seq } : {}),
        ...(files.length ? { images: files } : {}),
        box: attached.lend(key),
      }
      if (!say?.(said, replyTo ? { re: replyTo.seq, quote: excerpt } : null, back, files, opts.box)) actions.send(channel.code, where, sent, opts)
      s.forget()
      setFilesNow([])
      setCue(null)
      update("")
      replying?.set(null)
      forgetUndo(area.current)
    }
    if (answered === undefined || answered <= 0) return go()
    area.current?.focus()
    boxWaits(key, true)
    look(async () => (await actions.answersIn(channel.code, where, answered)) || null, go)
  }
  const sendQueued = useEffectEvent(() => {
    const value = queued.current
    queued.current = null
    if (value !== null) send(value)
  })
  useEffect(() => {
    if (reading || busy) return
    boxWaits(key, false)
    sendQueued()
  }, [reading, busy, key])
  useEffect(() => () => boxWaits(key, false), [key])
  const ready = !busy && (!!text.trim() || files.length > 0)

  const stopOnEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return
    e.preventDefault()
    e.stopPropagation()
    cancel()
  }
  const putAway = () => {
    if (busy || !text.trim()) return
    if (!stash.add(text)) return toast(t("chat.composer.not.stashed"), "error")
    update("")
    forgetUndo(area.current)
    setCue({ key, back: false, left: stash.list.length + 1 })
  }
  const bringBack = async (row: Row) => {
    if (busy) return
    const { takeLine, whyNot } = await import("~/chat/take-line")
    const went = await takeLine(key, row.from, row.id)
    const why = whyNot(went)
    if (why) return toast(why, "error")
    if (went !== "taken") return
    setListOf(null)
    setCue({ key, back: true, left: rowsOf(key, older).length })
    requestAnimationFrame(() => {
      const el = area.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })
  }

  const closeList = () => {
    setListOf(null)
    area.current?.focus()
  }
  const dropRow = async (row: Row) => {
    if (row.id === DRAFT_ROW) await (await import("~/chat/take-line")).dropDraft(row)
    else dropLine(row.from, row.id)
    if (!rowsOf(key, older).length) closeList()
  }

  const quoteLine = useMemo(() => {
    if (excerpt) return excerpt.replace(/\s+/g, " ")
    if (target?.state === "deleted") return t("chat.message.deleted")
    return answering ? withNames(wordsRaw(answering.text), channel.nicknames, preview) : ""
  }, [excerpt, answering, target, channel.nicknames])

  return (
    <div className="compose" ref={box}>
      {deck?.({ text, lend })}
      {listed.length > 0 && (
        <ul className="mentions" role="listbox" aria-label={t("chat.composer.commands")} id={`${key}-commands`}>
          {listed.map((c, i) => (
            <li key={c.name} id={`${key}-commands-${i}`} role="option" aria-selected={i === s.pick}>
              <button type="button" tabIndex={-1} className={cx("mention-row task-row", i === s.pick && "is-on")} onMouseDown={(e) => e.preventDefault()} onClick={() => s.insert(`/${c.name} `)}>
                <span className="command-name">/{c.name}</span>
                {c.args && <span className="task-row-id">{c.args}</span>}
                <span className="task-row-title dim">{c.summary}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {listId(s) && (
        <Suspense fallback={null}>
          <Suggestions channel={channel} s={s} />
        </Suspense>
      )}
      <form
        ref={form}
        aria-busy={busy}
        className={cx("composer", quoting && "is-replying", dropping && "is-dropping")}
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
        {...dropZone}
      >
        {stash.list.length > 0 && (
          <div
            className="stash"
            onBlur={(e) => {
              if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
              setListOf(null)
            }}
          >
            {listOpen && (
              <Suspense fallback={null}>
                <StashList list={stash.list} box={key} other={direct && nickname(channel, direct.with)} onTake={(row) => void bringBack(row)} onDrop={(row) => void dropRow(row)} onClose={closeList} />
              </Suspense>
            )}
            <button
              type="button"
              className={cx("stash-chip", listOpen && "is-open")}
              aria-expanded={listOpen}
              title={newest && t("chat.composer.stashed.title", { keys: keysHint("S", true) })}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setListOf(listOpen ? null : key)}
            >
              <Icon name="tray" size={14} />
              <span>{tr("chat.composer.stashed.count", { n: <b>{stash.list.length}</b> })}</span>
            </button>
          </div>
        )}
        {(dropping || files.length > 0) && (
          <Suspense fallback={null}>
            {dropping && <DropHint anyFile={!!doc} />}
            <AttachedFiles files={files} locked={busy} anyFile={!!doc} onRemove={(i) => setFiles((now) => now.filter((_, j) => j !== i))} />
          </Suspense>
        )}
        {quoting && (
          <div className={cx("compose-reply", excerpt && "is-excerpt")}>
            <Icon name="reply" size={13} />
            <span className="compose-reply-text">
              {quoting.kind === "task"
                ? tr("chat.composer.quoting.task", { task: <b>{`T${quoting.task}`}</b> })
                : tr(excerpt ? "chat.composer.quoting" : "chat.composer.replying.to", { name: <b>{answersWhom}</b> })}{" "}
              <span className={excerpt ? "compose-reply-excerpt" : "dim"}>{excerpt ? `“${quoteLine.slice(0, 160)}${quoteLine.length > 160 ? "…" : ""}”` : quoteLine.slice(0, 160)}</span>
            </span>
            <button
              type="button"
              className="compose-reply-x"
              disabled={busy}
              aria-label={t("chat.composer.cancel.reply")}
              title={t("chat.composer.cancel.reply.esc")}
              onClick={() => replying?.set(null)}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
        )}
        <div className="composer-row">
          <button
            ref={plus}
            type="button"
            className="compose-attach"
            aria-label={t("chat.composer.add.image.gif")}
            title={t("chat.composer.add.image.gif")}
            aria-haspopup="menu"
            disabled={busy}
            data-gif-toggle
            onClick={addMenu}
          >
            <Icon name="plus" />
          </button>
          <Suspense fallback={null}>
            <Gifs open={gifsOpen} onReady={setGifsReady} onClose={closeGifs} onFile={(file) => (file ? attach([file]) : toast(t("chat.composer.gif.failed"), "error"))} />
          </Suspense>
          <input
            ref={picker}
            type="file"
            accept={doc ? undefined : [...IMAGE_TYPES].join(",")}
            multiple
            hidden
            onChange={(e) => {
              attach([...(e.target.files ?? [])])
              e.target.value = ""
            }}
          />
          <textarea
            ref={area}
            data-undo={key}
            rows={1}
            value={text}
            readOnly={busy}
            aria-label={t("chat.composer.message")}
            aria-autocomplete="list"
            aria-controls={list}
            aria-activedescendant={list && options > 0 && s.pick >= 0 && s.pick < options ? `${list}-${s.pick}` : undefined}
            placeholder={excerpt ? t("chat.composer.say.about.it") : answersWhom ? t("chat.composer.reply.to", { name: answersWhom }) : placeholder}
            onChange={(e) => {
              setCue(null)
              update(e.target.value, e.target.selectionStart)
            }}
            onSelect={(e) => s.moved(e.currentTarget.selectionStart)}
            onPaste={paste}
            onKeyDown={(e) => {
              if (composing(e)) return
              if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
                e.preventDefault()
                if (!e.shiftKey) putAway()
                else if (newest) void bringBack(newest)
                return
              }
              if (busy) return stopOnEscape(e)
              if (e.key === "ArrowUp" && !options && !text && !files.length && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
                const last = lastOwn(channel.messages, where, inThread)
                if (last) {
                  e.preventDefault()
                  startEditing(channel.code, last.seq, at)
                  if (!e.currentTarget.closest(".main, .panel")?.querySelector(`[data-seq="${last.seq}"]`)) openMessage(channel.code, last.seq)
                  return
                }
              }
              if (options && e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
                e.preventDefault()
                send()
                return
              }
              const enter = e.key === "Enter"
              if (
                s.keys(e, {
                  count: listed.length,
                  choose: (i) => {
                    const c = listed[i]
                    if (c && enter && running?.command === c) send()
                    else if (c) s.insert(`/${c.name} `)
                  },
                })
              )
                return
              if (e.key === "Escape" && quoting) {
                e.preventDefault()
                e.stopPropagation()
                replying?.set(null)
                return
              }
              if (sendsOn(e)) {
                e.preventDefault()
                send()
              }
            }}
          />
          <button type="submit" className={cx("send", ready && "is-ready")} aria-label={t("chat.composer.send")} title={sendTitle()} disabled={!ready}>
            <Icon name="send" />
          </button>
        </div>
      </form>
      {running && !cue && (
        <p className="compose-hint" role="status">
          <b>/{running.command.name}</b> <span>·</span> {running.command.summary} <span>·</span> {tr("chat.composer.key.runs.it", { key: <kbd>↩</kbd> })}
          {running.command.args && !running.args ? ` · ${running.command.args}` : ""}
        </p>
      )}
      {cue && (
        <p className="compose-hint" role="status">
          <b>{cue.back ? t("chat.composer.back.from.stash") : t("chat.composer.stashed")}</b> <span>·</span>{" "}
          {cue.back ? (
            t("chat.composer.left", { count: cue.left })
          ) : (
            <>
              {tr("chat.composer.key.brings.back", { key: <kbd>{keysHint("S", true)}</kbd> })}
              {cue.lost ? ` · ${cue.lost === 1 ? t("chat.composer.lost.file") : t("chat.composer.lost.files", { count: cue.lost })}` : ""}
            </>
          )}
        </p>
      )}
    </div>
  )
}
