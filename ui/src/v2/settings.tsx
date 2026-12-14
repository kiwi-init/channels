import "~/i18n/en/settings"
import "~/styles/settings.css"

import { useEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { useGlide } from "~/kit/glide"
import { haptic } from "~/kit/haptic"
import { GlyphIcon, Icon } from "~/kit/icons"
import { useNow } from "~/kit/time"
import { useApp, useGo, useNav, type Section } from "~/nav"
import { Current, SECTIONS } from "~/settings/settings"
import { undoHeld } from "~/v2/held"
import { clearSettingsUndo, holdShownInline, settingsBadges, undoSettings, useSettingsHeld, useSettingsPreviewing, useSettingsUndo } from "~/v2/settings-state"
import { useTrap } from "~/v2/trap"

function badgeFor(section: Section, badges: ReturnType<typeof settingsBadges>): number {
  if (section === "computers") return badges.computers
  if (section === "agents") return badges.agents
  if (section === "about") return badges.about
  return 0
}

function UndoBar({ id, label, until, ms, more, tone, onUndo }: { id: string | number; label: string; until: number; ms: number; more: number; tone: "live" | "alert"; onUndo: () => void }) {
  const [left] = useState(() => Math.max(0, until - Date.now()))
  return (
    <div key={String(id)} className={cx("v2-set-undo", `is-${tone}`)} role="status">
      <Icon name={tone === "alert" ? "close" : "check"} size={14} />
      <span className="v2-set-undo-label">{label}</span>
      {more > 0 && <span className="v2-set-undo-more num">+{more}</span>}
      <button type="button" className="v2-set-undo-btn" onClick={onUndo}>
        {t("settings.undo")}
      </button>
      <span className="v2-set-undo-line" style={{ animationDuration: `${ms}ms`, animationDelay: `${left - ms}ms` }} aria-hidden="true" />
    </div>
  )
}

export function SettingsSheet() {
  const { app } = useApp()
  const nav = useNav()
  const go = useGo()
  const now = useNow(60_000)
  const close = () => {
    clearSettingsUndo()
    go({ to: "back" })
  }
  const box = useRef<HTMLDivElement>(null)
  const sideRef = useGlide<HTMLElement>(".v2-sheet-row.is-on")
  const previewing = useSettingsPreviewing()
  const undo = useSettingsUndo()
  const held = useSettingsHeld()
  const lastHeld = held.at(-1) ?? null
  const offPageHeld = held.filter((h) => !holdShownInline(h.id, nav.section))
  const barHeld = offPageHeld.at(-1) ?? null
  const badges = settingsBadges(app.account, app.computer, now)
  useTrap(box)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector("dialog[open]")) return
      if (e.key === "Escape") {
        clearSettingsUndo()
        go({ to: "back" })
        return
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        const el = e.target
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return
        if (lastHeld) {
          e.preventDefault()
          if (undoHeld(lastHeld.id)) haptic("levelChange")
        } else if (undo) {
          e.preventDefault()
          if (undoSettings()) haptic("levelChange")
        }
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [go, lastHeld, undo])

  const bar = barHeld
    ? {
        id: barHeld.id,
        label: barHeld.label,
        until: barHeld.until,
        ms: barHeld.ms,
        more: offPageHeld.length - 1,
        tone: "alert" as const,
        onUndo: () => {
          if (undoHeld(barHeld.id)) haptic("levelChange")
        },
      }
    : undo
      ? {
          id: undo.id,
          label: undo.label,
          until: undo.until,
          ms: undo.ms,
          more: 0,
          tone: "live" as const,
          onUndo: () => {
            if (undoSettings()) haptic("levelChange")
          },
        }
      : null

  return (
    <div className={cx("v2-scrim is-center", previewing && "is-previewing")} onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="v2-sheet" ref={box} role="dialog" aria-modal="true" aria-label={t("settings.settings.title")}>
        <nav className="v2-sheet-side" ref={sideRef} aria-label={t("settings.settings.sections")}>
          <h1 className="v2-sheet-title">{t("settings.settings.title")}</h1>
          <ul>
            {SECTIONS.map(([id, label, icon]) => {
              const on = nav.section === id
              const count = badgeFor(id, badges)
              return (
                <li key={id}>
                  <button
                    type="button"
                    className={cx("v2-sheet-row", on && "is-on")}
                    aria-current={on ? "page" : undefined}
                    onClick={() => {
                      if (!on) {
                        haptic("alignment")
                        go({ to: "settings", section: id })
                      }
                    }}
                  >
                    <span className="v2-sheet-tile">{typeof icon === "string" ? <Icon name={icon} size={14} /> : <GlyphIcon glyph={icon} size={14} />}</span>
                    <span className="v2-sheet-label">{t(label)}</span>
                    {count > 0 && <span className="v2-sheet-badge num">{count}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        </nav>
        <div className="v2-sheet-detail">
          <div className="v2-sheet-scroll">
            <button type="button" className="v2-glyph-btn v2-sheet-close" aria-label={t("settings.settings.back")} title={t("settings.settings.back")} onClick={close}>
              <Icon name="close" size={15} />
            </button>
            <div className="v2-sheet-body set-body" key={nav.section}>
              <Current section={nav.section} />
            </div>
          </div>
          {bar && <UndoBar key={String(bar.id)} {...bar} />}
        </div>
      </div>
    </div>
  )
}
