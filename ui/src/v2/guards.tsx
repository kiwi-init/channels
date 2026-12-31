import "~/i18n/en/v2"
import { type ReactNode, Suspense, useRef } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Boundary } from "~/kit/boundary"
import { sayLost } from "~/kit/held"
import { Icon } from "~/kit/icons"
import { scrimDismiss, useDismiss, useEscape } from "~/v2/dismiss"
import { SIDE_ID, SideToggle } from "~/v2/side-toggle"
import { useTrap } from "~/v2/trap"

export function CrashedSheet({ palette = false, close, children }: { palette?: boolean; close: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  useEscape(true, close, { modal: true })
  return (
    <div className={cx("v2-scrim", palette ? "is-palette" : "is-center")} onPointerDown={(e) => scrimDismiss(e, close)}>
      <div ref={box} className="v2-new v2-crashed" role="dialog" aria-modal="true" aria-label={t("kit.boundary.view.title")}>
        <button type="button" className="v2-glyph-btn" aria-label={t("v2.new.close")} title={t("v2.new.close")} onClick={close}>
          <Icon name="close" size={15} />
        </button>
        {children}
      </div>
    </div>
  )
}

export function SheetGuard({ palette = false, close, children }: { palette?: boolean; close: () => void; children: ReactNode }) {
  return (
    <Boundary
      onCrash={sayLost}
      frame={(crashed) => (
        <CrashedSheet palette={palette} close={close}>
          {crashed}
        </CrashedSheet>
      )}
    >
      <Suspense fallback={null}>{children}</Suspense>
    </Boundary>
  )
}

export function CrashedSide({ over, close, children }: { over: boolean; close: () => void; children: ReactNode }) {
  const root = useRef<HTMLElement>(null)
  useDismiss(over, close, root)
  return (
    <nav className={cx("v2-side", over && "is-over")} id={SIDE_ID} ref={root} aria-label={t("v2.channels")}>
      <div className="v2-side-strip">
        <SideToggle open onToggle={close} />
      </div>
      {children}
    </nav>
  )
}

export function CrashedBar({ sideOpen, openSide, retry, again, end }: { sideOpen: boolean; openSide: () => void; retry: () => void; again: boolean; end: ReactNode }) {
  return (
    <header className="v2-bar">
      <div className="v2-bar-lead" role="alert">
        {!sideOpen && <SideToggle open={false} onToggle={openSide} />}
        <span className="v2-bar-title is-here">{t("kit.boundary.view.title")}</span>
        <button type="button" className="btn is-small" onClick={retry}>
          {t("kit.boundary.retry")}
        </button>
        {again && (
          <button type="button" className="btn is-small" onClick={() => location.reload()}>
            {t("kit.boundary.reload")}
          </button>
        )}
      </div>
      {end}
    </header>
  )
}
