import "~/i18n/en/settings"

import type { TextFont } from "@kiwi/app/theme.ts"
import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Track } from "~/kit/glide"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import type { Held } from "~/v2/held"
import { setSettingsPreviewing } from "~/v2/settings-state"

export interface SizeStop {
  value: number
  label: string
}

export function nearestStop(clientX: number, rect: { left: number; width: number }, count: number): number {
  if (count <= 1 || rect.width <= 0) return 0
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
  return Math.round(ratio * (count - 1))
}

export function SizeSlider({ value, stops, onChange, onCommit }: { value: number; stops: readonly SizeStop[]; onChange: (value: number) => void; onCommit: (from: number, to: number) => void }) {
  const track = useRef<HTMLDivElement>(null)
  const drag = useRef<{ active: boolean; start: number; last: number }>({ active: false, start: value, last: value })
  const [dragging, setDragging] = useState(false)
  const idx = Math.max(
    0,
    stops.findIndex((s) => s.value === value)
  )
  const pct = stops.length > 1 ? (idx / (stops.length - 1)) * 100 : 0

  const stepTo = (nextIdx: number, commitNow: boolean) => {
    const clamped = Math.max(0, Math.min(stops.length - 1, nextIdx))
    const target = stops[clamped]
    if (!target) return
    if (commitNow) {
      if (target.value === value) return
      const prev = value
      haptic("alignment")
      onChange(target.value)
      onCommit(prev, target.value)
      return
    }
    if (target.value !== drag.current.last) {
      drag.current.last = target.value
      haptic("alignment")
      onChange(target.value)
    }
  }

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return
    const el = track.current
    if (!el) return
    e.preventDefault()
    el.setPointerCapture(e.pointerId)
    drag.current = { active: true, start: value, last: value }
    setDragging(true)
    setSettingsPreviewing(true)
    stepTo(nearestStop(e.clientX, el.getBoundingClientRect(), stops.length), false)
  }

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current.active || !track.current) return
    stepTo(nearestStop(e.clientX, track.current.getBoundingClientRect(), stops.length), false)
  }

  const finish = () => {
    if (!drag.current.active) return
    const { start, last } = drag.current
    drag.current.active = false
    setDragging(false)
    setSettingsPreviewing(false)
    if (last !== start) {
      haptic("levelChange")
      onCommit(start, last)
    }
  }

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault()
      stepTo(idx + 1, true)
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault()
      stepTo(idx - 1, true)
    } else if (e.key === "Home") {
      e.preventDefault()
      stepTo(0, true)
    } else if (e.key === "End") {
      e.preventDefault()
      stepTo(stops.length - 1, true)
    }
  }

  const current = stops[idx]
  return (
    <div className={cx("v2-size-slider", dragging && "is-dragging")}>
      <div className="v2-size-rail">
        <span className="v2-size-aa is-sm" aria-hidden="true">
          {t("settings.appearance.sample")}
        </span>
        <div className="v2-size-body">
          <div
            ref={track}
            className="v2-size-track"
            role="slider"
            tabIndex={0}
            aria-label={t("settings.sections.text.size")}
            aria-valuemin={stops[0]?.value ?? -1}
            aria-valuemax={stops.at(-1)?.value ?? 3}
            aria-valuenow={value}
            aria-valuetext={current?.label}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={finish}
            onPointerCancel={finish}
            onKeyDown={onKey}
          >
            <span className="v2-size-bar" aria-hidden="true">
              <span className="v2-size-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="v2-size-stops" aria-hidden="true">
              {stops.map((s, i) => (
                <span key={s.value} className={cx("v2-size-dot", i <= idx && "is-passed", i === idx && "is-on")} />
              ))}
            </span>
            <span className="v2-size-thumb" style={{ left: `${pct}%` }} aria-hidden="true" />
          </div>
          <div className="v2-size-labels">
            {stops.map((s, i) => (
              <button
                key={s.value}
                type="button"
                className={cx("v2-size-label", i === idx && "is-on")}
                style={{ left: `${(i / Math.max(1, stops.length - 1)) * 100}%` }}
                onClick={() => stepTo(i, true)}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
        <span className="v2-size-aa is-lg" aria-hidden="true">
          {t("settings.appearance.sample")}
        </span>
      </div>
    </div>
  )
}

export function FontPicker({ value, options, onChange }: { value: TextFont; options: readonly (readonly [TextFont, string])[]; onChange: (font: TextFont) => void }) {
  return (
    <Track className="seg v2-font-seg" role="group" aria-label={t("settings.sections.font")}>
      {options.map(([v, text]) => (
        <button
          key={v}
          type="button"
          data-font-preview={v}
          aria-pressed={v === value}
          onClick={() => {
            if (v === value) return
            haptic("alignment")
            onChange(v)
          }}
        >
          {text}
        </button>
      ))}
    </Track>
  )
}

export function HoldInline({ held, onUndo, tone = "alert" }: { held: Held; onUndo: () => void; tone?: "alert" | "live" }) {
  const [left] = useState(() => Math.max(0, held.until - Date.now()))
  return (
    <span className={cx("v2-set-hold", `is-${tone}`)} role="status">
      <span className="v2-set-hold-text">{held.label}</span>
      <button type="button" className="v2-set-hold-undo" onClick={onUndo}>
        {t("settings.undo")}
      </button>
      <span className="v2-set-hold-line" style={{ animationDuration: `${held.ms}ms`, animationDelay: `${left - held.ms}ms` }} aria-hidden="true" />
    </span>
  )
}

export function LiveMark({ label }: { label: string }) {
  return (
    <span className="v2-set-done" role="status">
      <Icon name="check" size={13} />
      <span>{label}</span>
    </span>
  )
}
