import "~/i18n/en/chat-later"
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react"

import "~/styles/search.css"
import { useNames, useTaskIds } from "~/chat/conversation"
import { MessageRow } from "~/chat/message"
import type { Older, Places } from "~/chat/search-box"
import { whereLabel } from "~/chat/search-hits"
import { paintHits } from "~/chat/search-paint"
import { t } from "~/i18n/i18n"
import { Loading } from "~/kit/bits"
import { day, sameDay } from "~/kit/time"
import type { Channel, Message, OlderHit, Where } from "~/model"
import { useActions } from "~/nav"
import { wrote } from "~/words"

const asMessage = (o: OlderHit): Message => ({ seq: o.seq, from: o.from, at: o.at, text: wrote(o.text), where: o.where })

const SETTLE_MS = 1000
const SETTLE_AT_MOST_MS = 3000

export function OlderView({ channel, older, places, onBack }: { channel: Channel; older: Older; places?: Places; onBack: () => void }) {
  const label = (where: Where) => places?.name(where) ?? whereLabel(channel, where)
  const actions = useActions()
  const names = useNames(channel)
  const tasks = useTaskIds(channel)
  const [loaded, setLoaded] = useState<{ seq: number; rows: OlderHit[] | null } | null>(null)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let gone = false
    void actions.olderAround(channel.code, older.seq).then(
      (rows: OlderHit[] | null) => !gone && setLoaded({ seq: older.seq, rows }),
      () => !gone && setLoaded({ seq: older.seq, rows: null })
    )
    return () => {
      gone = true
    }
  }, [actions, channel.code, older.seq])

  const rows = loaded?.seq === older.seq ? loaded.rows : undefined
  const hitAt = rows?.find((o) => o.seq === older.seq)?.at
  useLayoutEffect(() => {
    const feed = scroller.current
    const row = feed?.querySelector<HTMLElement>(`[data-seq="${older.seq}"]`)
    if (!feed || !row) return
    let at = 0
    let frame = 0
    const center = () => {
      row.scrollIntoView({ block: "center" })
      at = feed.scrollTop
    }
    center()
    const cutShort = () => feed.scrollTop < at && feed.scrollTop >= feed.scrollHeight - feed.clientHeight - 1
    const movedByReader = () => {
      if (cutShort()) at = feed.scrollTop
      return Math.abs(feed.scrollTop - at) > 1
    }
    const until = performance.now() + SETTLE_AT_MOST_MS
    const settling = new ResizeObserver(() => {
      if (movedByReader()) return letGo()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => (movedByReader() ? letGo() : center()))
      clearTimeout(settled)
      settled = setTimeout(letGo, Math.min(SETTLE_MS, until - performance.now()))
    })
    const letGo = () => {
      clearTimeout(settled)
      cancelAnimationFrame(frame)
      settling.disconnect()
      feed.removeEventListener("scroll", scrolled)
    }
    const scrolled = () => {
      if (movedByReader()) letGo()
    }
    let settled = setTimeout(letGo, SETTLE_MS)
    settling.observe(feed)
    feed.addEventListener("scroll", scrolled, { passive: true })
    paintHits(row.querySelector<HTMLElement>(".msg-text") ?? row, older.terms)
    row.classList.add("is-flash")
    return () => {
      letGo()
      paintHits(null, [])
    }
  }, [rows, older.seq, older.terms])

  return (
    <div className="feed-wrap older">
      <div className="older-bar" role="status">
        <span>{hitAt ? t("chat.older.view.viewing.around", { day: day(hitAt) }) : t("chat.older.view.viewing")}</span>
        <button type="button" className="btn is-small" onClick={onBack}>
          {t("chat.older.view.back")}
        </button>
      </div>
      <div className="feed" ref={scroller}>
        <div className="feed-list">
          {rows === undefined ? (
            <Loading />
          ) : rows === null || rows.length === 0 ? (
            <p className="search-none">{t("chat.older.view.missing")}</p>
          ) : (
            rows.map((o, i) => (
              <Fragment key={o.seq}>
                {(i === 0 || !sameDay(rows[i - 1]?.at ?? 0, o.at)) && (
                  <p className="day">
                    <span>{day(o.at)}</span>
                  </p>
                )}
                {(i === 0 || label(rows[i - 1]!.where) !== label(o.where)) && <p className="older-where">{label(o.where)}</p>}
                <MessageRow channel={channel} m={asMessage(o)} compact={i > 0 && rows[i - 1]?.from === o.from && sameDay(rows[i - 1]!.at, o.at)} names={names} tasks={tasks} older />
              </Fragment>
            ))
          )}
        </div>
      </div>
    </div>
  )
}
