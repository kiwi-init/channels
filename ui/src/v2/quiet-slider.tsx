import "~/i18n/en/v2"
import "~/i18n/en/modals"
import { type CSSProperties, useState } from "react"

import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { HeldStrip, useHeld } from "~/kit/held"
import { quietHold } from "~/v2/channel-holds"

const STOPS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 240] as const

export function quietStops(now: number): number[] {
  return [...new Set([...STOPS, now])].sort((a, b) => a - b)
}

export const ladderOf = (minutes: number): [number, number, number] => [minutes, minutes * 2, minutes * 3]

export function span(minutes: number): string {
  if (minutes < 60) return t("v2.quiet.min", { n: String(minutes) })
  const hours = minutes / 60
  return t("v2.quiet.hours", { n: Number.isInteger(hours) ? String(hours) : hours.toFixed(1) })
}

export function QuietSlider({ code, minutes, can, onSet }: { code: string; minutes: number; can: boolean; onSet: (minutes: number) => void }) {
  const held = useHeld(quietHold(code), (value) => onSet(Number(value)))
  const waiting = held.value === null ? null : Number(held.value)
  const settled = waiting ?? minutes
  const [drag, setDrag] = useState<number | null>(null)
  const shown = drag ?? settled
  const stops = quietStops(minutes)
  const at = stops.indexOf(shown)
  const fill = stops.length > 1 ? at / (stops.length - 1) : 0
  const ladder = ladderOf(shown)
  const release = () => {
    if (drag === null) return
    setDrag(null)
    if (drag !== settled) held.hold(String(drag), t("v2.quiet.set", { time: span(drag) }))
  }
  return (
    <div className="v2-quiet">
      <div className="v2-quiet-head">
        <output className="v2-quiet-now num">{span(shown)}</output>
      </div>
      <input
        type="range"
        className="v2-quiet-range"
        min={0}
        max={stops.length - 1}
        step={1}
        value={at}
        disabled={!can}
        aria-label={t("modals.channel.settings.quiet")}
        aria-valuetext={span(shown)}
        style={{ "--fill": fill } as CSSProperties}
        onChange={(e) => {
          const next = stops[Number(e.target.value)]
          if (next === undefined || next === shown) return
          haptic(next === minutes ? "levelChange" : "alignment")
          setDrag(next)
        }}
        onPointerUp={release}
        onKeyUp={release}
        onBlur={release}
      />
      <ol className="v2-quiet-ladder" aria-hidden="true">
        {[t("v2.quiet.mover"), t("v2.quiet.lead"), t("v2.quiet.owner")].map((who, i) => (
          <li key={who}>
            <span className="v2-quiet-who">{who}</span>
            <span key={ladder[i]} className="v2-quiet-at num">
              {span(ladder[i] ?? 0)}
            </span>
          </li>
        ))}
      </ol>
      {waiting !== null && <HeldStrip text={t("v2.quiet.set", { time: span(waiting) })} at={held.at} onUndo={held.undo} undo={t("v2.decide.undo")} />}
    </div>
  )
}
