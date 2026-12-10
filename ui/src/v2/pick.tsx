import { type CSSProperties, type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react"

import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"

export interface PickOption {
  id: string
  label: string
  icon?: ReactNode
  note?: string
  disabled?: boolean
}

export function Pick({ label, value, options, onChange, className }: { label: string; value: string; options: readonly PickOption[]; onChange: (id: string) => void; className?: string }) {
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
