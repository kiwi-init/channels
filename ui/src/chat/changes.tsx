import "~/i18n/en/chat-later"
import PencilSimpleGlyph from "@phosphor-icons/core/light/pencil-simple-light.svg"
import TrashGlyph from "@phosphor-icons/core/light/trash-light.svg"
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"

import { tooLong } from "~/chat/drafts"
import { reasonNow, setReason, type ReasonKey } from "~/tasks/drafts"
import { askDelete, EditHere, startEditing, stopAskingDelete, stopEditing, useAskingDelete } from "~/chat/editing"
import { mentionNames } from "~/chat/linked"
import { composing } from "~/chat/send-keys"
import { t } from "~/i18n/i18n"
import { Confirm } from "~/kit/confirm"
import { GlyphIcon } from "~/kit/icons"
import { announce } from "~/kit/toasts"
import type { Channel, Message } from "~/model"
import { onePerPerson } from "~/names"
import { useAct } from "~/nav"
import { wordsRaw } from "~/words"

type Props = { kind: "tools" | "editor"; channel: Channel; m: Message }

export default function Changes({ kind, channel, m }: Props) {
  return kind === "tools" ? <Tools channel={channel} m={m} /> : <Whole channel={channel} m={m} />
}

function Tools({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  const asking = useAskingDelete(channel.code, m.seq)
  const at = useContext(EditHere)
  return (
    <>
      <button type="button" className="msg-tool" aria-label={t("chat.changes.edit")} title={t("chat.changes.edit")} onClick={() => startEditing(channel.code, m.seq, at)}>
        <GlyphIcon glyph={PencilSimpleGlyph} size={14} />
      </button>
      <button type="button" className="msg-tool" aria-label={t("chat.changes.delete")} title={t("chat.changes.delete")} onClick={() => askDelete(channel.code, m.seq)}>
        <GlyphIcon glyph={TrashGlyph} size={14} />
      </button>
      {createPortal(
        <Confirm
          open={asking}
          onClose={stopAskingDelete}
          title={t("chat.changes.delete.ask")}
          sub={t("chat.changes.delete.sub")}
          action={t("chat.changes.delete")}
          onConfirm={() => {
            stopAskingDelete()
            actions.deleteMessage(channel.code, m.seq)
          }}
        />,
        document.body
      )}
    </>
  )
}

function Whole({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  const { holdEarlier, earlierTo } = actions
  const code = channel.code
  const seq = m.seq
  const partial = !!m.partial
  const holdKey = useId()
  useEffect(() => {
    if (!partial) return
    let live = true
    holdEarlier(code, holdKey, seq)
    void earlierTo(code, seq).then((ok) => {
      if (!live || ok) return
      announce(t("chat.composer.edit.not.loaded"), "error")
      stopEditing()
    })
    return () => {
      live = false
      holdEarlier(code, holdKey, null)
    }
  }, [code, holdKey, seq, partial, holdEarlier, earlierTo])
  return partial ? null : <Editor channel={channel} m={m} />
}

function Editor({ channel, m }: { channel: Channel; m: Message }) {
  const { actions } = useAct()
  const kept: ReasonKey = { code: channel.code, field: `edit/${m.seq}` }
  const [text, setText] = useState(() => reasonNow(kept) || wordsRaw(m.text))
  const stop = () => {
    setReason(kept, "")
    stopEditing()
  }
  const area = useRef<HTMLTextAreaElement>(null)
  const mentions = useMemo(() => mentionNames(onePerPerson(channel.people), channel.former), [channel.people, channel.former])
  useEffect(() => {
    const el = area.current
    if (!el) return
    el.scrollIntoView({ block: "nearest" })
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  const save = () => {
    const next = text.trim()
    if (next && next !== wordsRaw(m.text).trim()) {
      const sent = mentions.sent(next)
      const long = tooLong(sent)
      if (long) {
        announce(long, "error")
        return
      }
      actions.editMessage(channel.code, m.seq, sent)
    }
    stop()
  }
  return (
    <div className="msg-edit">
      <textarea
        ref={area}
        className="input msg-edit-text"
        aria-label={t("chat.changes.edit.message")}
        rows={Math.min(8, Math.max(2, text.split("\n").length))}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          setReason(kept, e.target.value)
        }}
        onKeyDown={(e) => {
          if (composing(e)) return
          if (e.key === "Escape") {
            e.preventDefault()
            stop()
          } else if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault()
            save()
          }
        }}
      />
      <p className="msg-edit-foot">
        <span className="dim">{t("chat.changes.edit.keys")}</span>
        <button type="button" className="btn is-quiet is-small" onClick={stop}>
          {t("chat.changes.cancel")}
        </button>
        <button type="button" className="btn is-primary is-small" disabled={!text.trim()} onClick={save}>
          {t("chat.changes.save")}
        </button>
      </p>
    </div>
  )
}
