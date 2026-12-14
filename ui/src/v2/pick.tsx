import { type CSSProperties, type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react"

import { cx } from "~/kit/bits"
import { Track } from "~/kit/glide"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"

export interface PickOption {
  id: string
  label: string
  icon?: ReactNode
  note?: string
  disabled?: boolean
}

export const CHIPS_MAX = 5

export function chipsOf(options: readonly PickOption[], value: string): PickOption[] | null {
  const shown = options.filter((o) => !o.disabled || o.id === value)
  return shown.length >= 2 && shown.length <= CHIPS_MAX ? shown : null
}

export function Pick({
  label,
  value,
  options,
  onChange,
  className,
  chips,
}: {
  label: string
  value: string
  options: readonly PickOption[]
  onChange: (id: string) => void
  className?: string
  chips?: boolean
}) {
  const few = chips ? chipsOf(options, value) : null
  if (few) return <Chips label={label} value={value} options={few} onChange={onChange} className={className} />
  return <Menu label={label} value={value} options={options} onChange={onChange} className={className} />
}

function Chips({ label, value, options, onChange, className }: { label: string; value: string; options: readonly PickOption[]; onChange: (id: string) => void; className?: string | undefined }) {
  return (
    <Track className={cx("seg v2-chips", className)} role="group" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={o.id === value}
          disabled={o.disabled && o.id !== value}
          title={o.note}
          onClick={() => {
            if (o.id === value) return
            haptic("alignment")
            onChange(o.id)
          }}
        >
          {o.icon && <span className="v2-pick-icon">{o.icon}</span>}
          {o.label}
        </button>
      ))}
    </Track>
  )
}

function Menu({ label, value, options, onChange, className }: { label: string; value: string; options: readonly PickOption[]; onChange: (id: string) => void; className?: string | undefined }) {
  const id = useId()
  const anchor = `--pick${id.replace(/[^A-Za-z0-9_-]/g, "")}`
  const list = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const current = options.find((o) => o.id === value)
  const rows = () => [...(list.current?.querySelectorAll<HTMLButtonElement>("[role=option]:not(:disabled)") ?? [])]
  const shut = () => {
    list.current?.hidePopover()
    button.current?.focus()
  }
  const keys = (e: KeyboardEvent) => {
    const all = rows()
    const at = all.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const step = e.key === "ArrowDown" ? 1 : -1
      all[(at + step + all.length) % all.length]?.focus()
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault()
      ;(e.key === "Home" ? all[0] : all.at(-1))?.focus()
    } else if (e.key === "Tab") {
      shut()
    }
  }
  return (
    <>
      <button
        ref={button}
        type="button"
        className={cx("v2-pick", className)}
        style={{ anchorName: anchor } as CSSProperties}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        popoverTarget={`${id}-list`}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault()
            list.current?.showPopover()
          }
        }}
      >
        {current?.icon && <span className="v2-pick-icon">{current.icon}</span>}
        <span className="v2-pick-label">{current?.label ?? value}</span>
        <Icon name="down" size={11} />
      </button>
      <div
        ref={list}
        id={`${id}-list`}
        popover="auto"
        role="listbox"
        aria-label={label}
        className="v2-pick-pop"
        style={{ positionAnchor: anchor } as CSSProperties}
        onToggle={(e) => {
          const shown = (e as unknown as { newState: string }).newState === "open"
          setOpen(shown)
          if (shown) requestAnimationFrame(() => (list.current?.querySelector<HTMLButtonElement>("[aria-selected=true]:not(:disabled)") ?? rows()[0])?.focus())
        }}
        onKeyDown={keys}
      >
        {options.map((o) => (
          <button
            key={o.id}
            type="button"
            role="option"
            aria-selected={o.id === value}
            disabled={o.disabled}
            title={o.note}
            className={cx("v2-pick-row", o.id === value && "is-on")}
            onClick={() => {
              shut()
              if (o.id !== value) onChange(o.id)
            }}
          >
            {o.icon && <span className="v2-pick-icon">{o.icon}</span>}
            <span className="v2-grow">{o.label}</span>
            {o.id === value && <Icon name="check" size={12} />}
          </button>
        ))}
      </div>
    </>
  )
}
