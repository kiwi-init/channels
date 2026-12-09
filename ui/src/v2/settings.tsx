import "~/i18n/en/settings"
import "~/styles/settings.css"

import { useEffect, useRef } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { GlyphIcon, Icon } from "~/kit/icons"
import { useGo, useNav } from "~/nav"
import { Current, SECTIONS } from "~/settings/settings"
import { useTrap } from "~/v2/trap"

export function SettingsSheet() {
  const nav = useNav()
  const go = useGo()
  const close = () => go({ to: "back" })
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return
      go({ to: "back" })
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [go])
  return (
    <div className="v2-scrim is-center" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="v2-sheet" ref={box} role="dialog" aria-modal="true" aria-label={t("settings.settings.title")}>
        <nav className="v2-sheet-side" aria-label={t("settings.settings.sections")}>
          <h1 className="v2-sheet-title">{t("settings.settings.title")}</h1>
          <ul>
            {SECTIONS.map(([id, label, icon]) => {
              const on = nav.section === id
              return (
                <li key={id}>
                  <button type="button" className={cx("v2-sheet-row", on && "is-on")} aria-current={on ? "page" : undefined} onClick={() => go({ to: "settings", section: id })}>
                    <span className="v2-sheet-tile">{typeof icon === "string" ? <Icon name={icon} size={12} /> : <GlyphIcon glyph={icon} size={12} />}</span>
                    <span>{t(label)}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </nav>
        <div className="v2-sheet-detail">
          <button type="button" className="v2-glyph-btn v2-sheet-close" aria-label={t("settings.settings.back")} title={t("settings.settings.back")} onClick={close}>
            <Icon name="close" size={15} />
          </button>
          <div className="v2-sheet-body set-body" key={nav.section}>
            <Current section={nav.section} />
          </div>
        </div>
      </div>
    </div>
  )
}
