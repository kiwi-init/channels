import "~/i18n/en/github-later"
import { useEffect, useRef, type ReactNode } from "react"

import { t } from "~/i18n/i18n"
import { cx, IconButton } from "~/kit/bits"
import { WindowsFrame } from "~/shell/windows-frame"

type ModalSize = "narrow" | "wide"

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

const typedIn = (el: EventTarget | null): boolean =>
  el instanceof HTMLTextAreaElement ||
  (el instanceof HTMLInputElement && !["checkbox", "radio", "range", "file", "color", "button", "submit"].includes(el.type)) ||
  (el instanceof HTMLElement && el.isContentEditable)

export function Modal({
  open = true,
  onClose,
  stays,
  label,
  title,
  sub,
  lead,
  tabs,
  foot,
  size,
  className,
  children,
}: {
  open?: boolean
  onClose: () => void
  stays?: boolean
  label: string
  title: ReactNode
  sub?: ReactNode
  lead?: ReactNode
  tabs?: ReactNode
  foot?: ReactNode
  size?: ModalSize
  className?: string
  children?: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const wanted = useRef(open)
  const pressed = useRef<EventTarget | null>(null)
  const typed = useRef(false)
  useEffect(() => {
    wanted.current = open
    const el = ref.current
    if (!el) return
    if (open && !el.open) {
      typed.current = false
      el.showModal()
      ;(el.querySelector<HTMLElement>("[autofocus]") ?? el).focus()
    }
    if (!open && el.open) el.close()
  }, [open])
  return (
    <dialog
      ref={ref}
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      className={cx("modal", size && `is-${size}`, !!tabs && "has-tabs", !children && "is-bare")}
      aria-label={label}
      onClose={(e) => {
        if (e.target === e.currentTarget && wanted.current) onClose()
      }}
      onPointerDown={(e) => {
        pressed.current = e.target
      }}
      onClick={(e) => {
        const started = pressed.current
        pressed.current = null
        if (!stays && !typed.current && e.target === e.currentTarget && started === e.currentTarget) onClose()
      }}
      onInput={(e) => {
        if (typedIn(e.target) && (e.target as HTMLElement).closest("dialog") === e.currentTarget) typed.current = true
      }}
      onKeyDown={(e) => {
        if (e.key !== "Tab" || e.defaultPrevented) return
        const stops = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && (el.offsetParent !== null || el === document.activeElement))
        if (!stops.length) return
        e.preventDefault()
        const at = stops.indexOf(document.activeElement as HTMLElement)
        const next = at < 0 ? (e.shiftKey ? stops.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length
        stops[next]?.focus()
      }}
    >
      {open && (
        <>
          <WindowsFrame />
          <header className={cx("modal-head", !!lead && "has-lead")}>
            {lead && <span className="modal-lead">{lead}</span>}
            <div className="modal-title">
              <h2>{title}</h2>
              {sub && <p>{sub}</p>}
            </div>
            <IconButton icon="close" label={t("kit.modal.close")} onClick={onClose} />
            {tabs && <div className="modal-tabs">{tabs}</div>}
          </header>
          {children && <div className={cx("modal-body", className)}>{children}</div>}
          {foot && <footer className="modal-foot">{foot}</footer>}
        </>
      )}
    </dialog>
  )
}
