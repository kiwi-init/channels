import { Suspense, useEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { haptic } from "~/kit/haptic"
import { Icon } from "~/kit/icons"
import { later } from "~/kit/later"
import type { Channel } from "~/model"
import { openAsks } from "~/needs/open"
import { useGo } from "~/nav"

const NeedsYou = later(() => import("~/needs/needs").then((m) => m.NeedsYou))

const CLEAR_MS = 900

export function NeedsDrawer({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const go = useGo()
  const root = useRef<HTMLElement>(null)
  const count = openAsks(channel).length
  const [clear, setClear] = useState(false)
  if (count === 0 && !clear) setClear(true)
  if (count > 0 && clear) setClear(false)
  useEffect(() => {
    if (!clear) return
    haptic("levelChange")
    const timer = setTimeout(onClose, CLEAR_MS)
    return () => clearTimeout(timer)
  }, [clear, onClose])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose()
    }
    const down = (e: PointerEvent) => {
      const target = e.target as Element
      if (root.current && !root.current.contains(target) && !target.closest?.("[data-needs-opener], .menu, dialog")) onClose()
    }
    window.addEventListener("keydown", key)
    window.addEventListener("pointerdown", down)
    return () => {
      window.removeEventListener("keydown", key)
      window.removeEventListener("pointerdown", down)
    }
  }, [onClose])
  return (
    <aside className="v2-needs-drawer" ref={root} aria-label={t("v2.state.needs")}>
      <header className="v2-needs-head">
        <h2>{t("v2.state.needs")}</h2>
        {count > 0 && <span className="v2-rail-count num is-needs">{count}</span>}
        <button type="button" className="v2-needs-page" onClick={() => (onClose(), go({ to: "tab", tab: "needs" }))}>
          {t("v2.needs.page")}
        </button>
        <button type="button" className="v2-bar-btn" aria-label={t("v2.needs.close")} title={t("v2.needs.close")} onClick={onClose}>
          <Icon name="close" size={14} />
        </button>
      </header>
      <div className="v2-needs-body">
        {clear ? (
          <div className="v2-needs-clear" role="status">
            <svg className="needs-tick" viewBox="0 0 40 40" aria-hidden="true">
              <circle cx="20" cy="20" r="18" pathLength={1} />
              <path d="M13 20.5l5 5 9-10" pathLength={1} />
            </svg>
            <p>{t("v2.needs.clear")}</p>
          </div>
        ) : (
          <Suspense fallback={null}>
            <NeedsYou channel={channel} />
          </Suspense>
        )}
      </div>
    </aside>
  )
}
