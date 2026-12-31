import "~/i18n/en/v2"
import { type CSSProperties, type PointerEvent as ReactPointerEvent, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { haptic } from "~/kit/haptic"
import { holdStill } from "~/kit/hold-still"
import { trusted, type Person, type Powers } from "~/model"

export type Access = "reads" | "member" | "trusted"

const ACCESS: readonly Access[] = ["reads", "member", "trusted"]

export interface AccessState {
  readOnly: boolean
  powers: Powers
}

type Who = Pick<Person, "readOnly" | "addsAgents" | "answersDecisions" | "managesAgents">

export const stateOf = (p: Who): AccessState => ({
  readOnly: !!p.readOnly,
  powers: { addsAgents: !!p.addsAgents, answersDecisions: !!p.answersDecisions, managesAgents: !!p.managesAgents },
})

export const accessOf = (p: Who): Access => (p.readOnly ? "reads" : trusted(stateOf(p).powers) ? "trusted" : "member")

const NONE: Powers = { addsAgents: false, answersDecisions: false, managesAgents: false }
const ALL: Powers = { addsAgents: true, answersDecisions: true, managesAgents: true }

export function stateFor(level: Access, was: AccessState): AccessState {
  if (level === "reads") return { ...was, readOnly: true }
  if (level === "trusted") return { readOnly: false, powers: ALL }
  return { readOnly: false, powers: trusted(was.powers) ? NONE : was.powers }
}

export interface AccessWrites {
  setReadOnly(on: boolean): void
  setPowers(powers: Partial<Powers>): void
}

export function writeAccess(from: AccessState, to: AccessState, w: AccessWrites): void {
  if (from.readOnly !== to.readOnly) w.setReadOnly(to.readOnly)
  const changed = (Object.keys(to.powers) as (keyof Powers)[]).filter((k) => from.powers[k] !== to.powers[k])
  if (changed.length) w.setPowers(Object.fromEntries(changed.map((k) => [k, to.powers[k]])))
}

const WORDS: Record<Access, () => string> = {
  reads: () => t("v2.people.access.reads"),
  member: () => t("v2.people.access.member"),
  trusted: () => t("v2.people.access.trusted"),
}

export function stepOf(key: string, at: number, count: number): number {
  if (key === "Home") return 0
  if (key === "End") return count - 1
  const by = key === "ArrowRight" || key === "ArrowDown" ? 1 : key === "ArrowLeft" || key === "ArrowUp" ? -1 : 0
  return Math.min(count - 1, Math.max(0, at + by))
}

export const accessWord = (a: Access): string => WORDS[a]()

export function AccessSlider({ name, value, onPick }: { name: string; value: Access; onPick: (a: Access) => void }) {
  const track = useRef<HTMLDivElement>(null)
  const stops = useRef(new Map<Access, HTMLButtonElement>())
  const held = useRef<Access | null>(null)
  const [drag, setDrag] = useState<Access | null>(null)
  const shown = drag ?? value
  const at = (e: ReactPointerEvent): Access => {
    const box = track.current?.getBoundingClientRect()
    if (!box) return held.current ?? value
    const i = Math.floor(((e.clientX - box.left) / box.width) * ACCESS.length)
    return ACCESS[Math.min(ACCESS.length - 1, Math.max(0, i))] ?? held.current ?? value
  }
  const pick = (a: Access) => {
    held.current = null
    setDrag(null)
    if (a !== value) {
      haptic("generic")
      onPick(a)
    }
  }
  const cancel = () => {
    held.current = null
    setDrag(null)
  }
  const finish = () => {
    const a = held.current
    if (a) pick(a)
  }
  return (
    <div
      ref={track}
      className={cx("v2-access", `is-${shown}`, drag && "is-dragging")}
      role="radiogroup"
      aria-label={t("v2.people.access", { name })}
      style={{ "--at": ACCESS.indexOf(shown) } as CSSProperties}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        holdStill(e)
        const next = at(e)
        held.current = next
        setDrag(next)
      }}
      onPointerMove={(e) => {
        if (!held.current) return
        const next = at(e)
        if (next !== held.current) {
          haptic("alignment")
          held.current = next
          setDrag(next)
        }
      }}
      onPointerUp={(e) => {
        if (held.current) pick(at(e))
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={finish}
    >
      <span className="v2-access-pill" aria-hidden="true" />
      {ACCESS.map((a) => (
        <button
          key={a}
          type="button"
          role="radio"
          aria-checked={a === value}
          tabIndex={a === value ? 0 : -1}
          ref={(el) => {
            if (el) stops.current.set(a, el)
            else stops.current.delete(a)
          }}
          className={cx("v2-access-stop", a === shown && "is-on")}
          onClick={(e) => e.detail === 0 && pick(a)}
          onKeyDown={(e) => {
            const next = ACCESS[stepOf(e.key, ACCESS.indexOf(value), ACCESS.length)]
            if (!next || next === value) return
            e.preventDefault()
            pick(next)
            stops.current.get(next)?.focus()
          }}
        >
          {accessWord(a)}
        </button>
      ))}
    </div>
  )
}
