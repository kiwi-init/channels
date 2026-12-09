import { useEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { useApp, useGo, useNav } from "~/nav"
import { V2_PALETTE } from "~/v2/flag"
import { projectCards, type ProjectCard } from "~/v2/parts"

const SIDE_KEY = "kiwi:v2:side"

const SIDE_ID = "v2-side"

export function useSide(wide: boolean): { open: boolean; set: (open: boolean) => void } {
  const [kept, setKept] = useState<boolean | null>(() => {
    const was = localStorage.getItem(SIDE_KEY)
    return was === null ? null : was === "1"
  })
  const [narrow, setNarrow] = useState<{ wide: boolean; open: boolean }>({ wide, open: false })
  const open = wide ? (kept ?? true) : narrow.wide === wide && narrow.open
  const set = (next: boolean) => {
    if (!wide) return setNarrow({ wide, open: next })
    setKept(next)
    localStorage.setItem(SIDE_KEY, next ? "1" : "0")
  }
  return { open, set }
}

export function SideToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const label = open ? t("v2.side.hide") : t("v2.side.show")
  return (
    <button type="button" className="v2-bar-btn" aria-label={label} title={label} aria-controls={SIDE_ID} aria-expanded={open} onClick={onToggle}>
      <Icon name="sidebar" size={16} />
    </button>
  )
}

export function Sidebar({ over, close, onToggle }: { over: boolean; close: () => void; onToggle: () => void }) {
  const { app } = useApp()
  const go = useGo()
  const nav = useNav()
  const root = useRef<HTMLElement>(null)
  const cards = projectCards(app.channels, app.home)
  const current = nav.page === "channel" ? nav.channel : null
  const after = (then: () => void) => {
    if (over) close()
    then()
  }
  useEffect(() => {
    if (!over) return
    const down = (e: PointerEvent) => {
      const target = e.target as Element
      if (root.current && !root.current.contains(target) && !target.closest?.(`[aria-controls="${SIDE_ID}"]`)) close()
    }
    window.addEventListener("pointerdown", down)
    return () => window.removeEventListener("pointerdown", down)
  }, [over, close])
  return (
    <nav className={cx("v2-side", over && "is-over")} id={SIDE_ID} ref={root} aria-label={t("v2.channels")}>
      <div className="v2-side-strip">
        <SideToggle open onToggle={onToggle} />
      </div>
      <div className="v2-side-acts">
        <button type="button" className="v2-side-row" onClick={() => after(() => go({ to: "dialog", dialog: "new-channel" }))}>
          <Icon name="plus" size={14} />
          <span className="v2-side-name">{t("v2.new.channel")}</span>
        </button>
        <button type="button" className="v2-side-row" onClick={() => after(() => window.dispatchEvent(new Event(V2_PALETTE)))}>
          <Icon name="search" size={14} />
          <span className="v2-side-name">{t("v2.palette.open")}</span>
        </button>
      </div>
      <div className="v2-side-list">
        <button type="button" className={cx("v2-side-head", !current && nav.page === "channel" && "is-current")} onClick={() => after(() => go({ to: "home" }))}>
          {t("v2.channels")}
        </button>
        {cards.length === 0 ? (
          <p className="v2-side-empty">{t("v2.side.none")}</p>
        ) : (
          cards.map((card) => <ChannelRow key={card.code} card={card} on={card.code === current} pick={() => after(() => go({ to: "channel", code: card.code }))} />)
        )}
      </div>
      <div className="v2-side-foot">
        <button type="button" className="v2-side-row" onClick={() => after(() => go({ to: "dialog", dialog: "join" }))}>
          <Icon name="forward" size={14} />
          <span className="v2-side-name">{t("v2.join.title")}</span>
        </button>
        <button type="button" className={cx("v2-side-row", nav.page === "settings" && "is-current")} onClick={() => after(() => go(nav.page === "settings" ? { to: "back" } : { to: "settings" }))}>
          <Icon name="gear" size={14} />
          <span className="v2-side-name">{t("v2.settings")}</span>
          {app.account?.name && <span className="v2-side-meta">{app.account.name}</span>}
        </button>
      </div>
    </nav>
  )
}

function ChannelRow({ card, on, pick }: { card: ProjectCard; on: boolean; pick: () => void }) {
  const state = card.needsYou > 0 ? "needs" : card.working > 0 ? "working" : null
  const count = card.needsYou || card.unread
  return (
    <button type="button" className={cx("v2-side-row", on && "is-current")} aria-current={on ? "page" : undefined} onClick={pick}>
      <span className={cx("v2-dot", state && `is-${state}`)} aria-hidden="true" />
      <span className="v2-side-name">{card.title}</span>
      {count > 0 && <span className={cx("v2-side-count num", card.needsYou > 0 && "is-needs")}>{count}</span>}
    </button>
  )
}
