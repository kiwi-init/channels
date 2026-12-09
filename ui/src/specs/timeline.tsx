import "~/i18n/en/specs"
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"

import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { clock } from "~/kit/time"
import type { Channel, Spec } from "~/model"
import { nickname } from "~/names"
import { faceOf } from "~/specs/read"
import { indexAt, momentsOf, stepFor, type Moment } from "~/specs/moments"

const PLAY_MS = 650
const TRAIL = 2

export function Timeline({ channel, spec, action }: { channel: Channel; spec: Spec; action?: (at: number) => ReactNode }) {
  const moments = useMemo(() => momentsOf(channel, spec), [channel, spec])
  const [pin, setPin] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [dragging, setDragging] = useState(false)
  const track = useRef<HTMLDivElement>(null)
  const last = moments.length - 1
  const at = pin === null ? last : Math.min(pin, last)
  const live = pin === null || at === last

  useEffect(() => {
    if (!playing) return
    const id = setInterval(() => {
      setPin((was) => {
        const next = (was ?? last) + 1
        return next >= last ? null : next
      })
    }, PLAY_MS)
    return () => clearInterval(id)
  }, [playing, last])

  useEffect(() => {
    if (playing && pin === null) setPlaying(false)
  }, [playing, pin])

  if (moments.length < 2) return null
  const now = moments[at]!
  const go = (i: number) => {
    setPlaying(false)
    setPin(i >= last ? null : i)
  }
  const play = () => {
    if (playing) return setPlaying(false)
    if (live) setPin(0)
    setPlaying(true)
  }
  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const box = track.current?.getBoundingClientRect()
    if (box?.width) go(indexAt((e.clientX - box.left) / box.width, moments.length))
  }
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault()
      return play()
    }
    if (e.key === "Escape" && !live) {
      e.preventDefault()
      return go(last)
    }
    const to = stepFor(e.key, at, moments.length)
    if (to === null) return
    e.preventDefault()
    go(to)
  }
  const share = last ? at / last : 1
  const trail = moments.slice(Math.max(0, at - TRAIL), at + 1)
  return (
    <section className="tl" aria-label={t("specs.timeline")}>
      <div className="tl-bar">
        <button type="button" className="icon-btn" aria-label={t("specs.timeline.prev")} title={t("specs.timeline.prev")} disabled={at === 0} onClick={() => go(at - 1)}>
          <Icon name="back" size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={playing ? t("specs.timeline.pause") : t("specs.timeline.play")}
          title={playing ? t("specs.timeline.pause") : t("specs.timeline.play")}
          onClick={play}
        >
          <Icon name={playing ? "pause" : "play"} size={14} />
        </button>
        <button type="button" className="icon-btn" aria-label={t("specs.timeline.next")} title={t("specs.timeline.next")} disabled={live} onClick={() => go(at + 1)}>
          <Icon name="forward" size={14} />
        </button>
        <div
          ref={track}
          className={cx("tl-track", dragging && "is-dragging")}
          role="slider"
          tabIndex={0}
          aria-label={t("specs.timeline")}
          aria-valuemin={1}
          aria-valuemax={moments.length}
          aria-valuenow={at + 1}
          aria-valuetext={`${clock(now.at)} ${nickname(channel, now.who)} ${now.text}`}
          style={{ "--tl-at": share } as CSSProperties}
          onKeyDown={onKey}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            setDragging(true)
            pick(e)
          }}
          onPointerMove={(e) => dragging && pick(e)}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
        >
          <span className="tl-past" />
          {moments.map((m, i) =>
            m.kind === "commit" || (m.kind === "turn" && m.tone === "tone-alert") ? (
              <span key={m.key} className={cx("tl-mark", m.tone === "tone-alert" && "is-alert", i <= at && "is-past")} style={{ left: `${last ? (i / last) * 100 : 0}%` }} />
            ) : null
          )}
          <span className="tl-head">
            <span className="tl-knob" />
          </span>
        </div>
        <span className="tl-where num">{t("specs.timeline.where", { at: String(at + 1), count: String(moments.length) })}</span>
        {!live && (
          <button type="button" className="btn is-quiet is-small" onClick={() => go(last)}>
            {t("specs.timeline.now")}
          </button>
        )}
      </div>
      <ol className="tl-now" aria-live="polite">
        {trail.map((m) => (
          <MomentLine key={m.key} channel={channel} m={m} current={m === now} action={m === now ? action : undefined} />
        ))}
      </ol>
    </section>
  )
}

function MomentLine({ channel, m, current, action }: { channel: Channel; m: Moment; current: boolean; action?: ((at: number) => ReactNode) | undefined }) {
  return (
    <li className={cx("tl-line", current && "is-current", `is-${m.kind}`)}>
      <time className="tl-time">{clock(m.at)}</time>
      <Avatar person={faceOf(channel, m.who)} size="sm" />
      <span className="tl-text">
        <span className="tl-who">{nickname(channel, m.who)}</span> <span className={m.tone}>{m.text}</span>
      </span>
      {(m.task !== undefined || m.model) && <span className="tl-meta num">{[m.task !== undefined ? `T${m.task}` : null, m.model ?? null].filter(Boolean).join(" · ")}</span>}
      {action && <span className="tl-action">{action(m.at)}</span>}
    </li>
  )
}
