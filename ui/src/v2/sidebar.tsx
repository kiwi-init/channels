import { Suspense, useEffect, useRef, useState } from "react"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { keysHint } from "~/kit/keys"
import { later } from "~/kit/later"
import { openMenu } from "~/kit/menu-open"
import { useApp, useGo, useNav } from "~/nav"
import { V2_PALETTE } from "~/v2/flag"
import { projectCards, type ProjectCard } from "~/v2/parts"

const SideCards = later(() => import("~/shell/updates").then((m) => m.SideCards))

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
  const channelMenu = (code: string, at: { x: number; y: number }) => {
    const tile = app.channels.find((c) => c.code === code)
    if (!tile) return
    const there = (modal: Parameters<typeof go>[0]) => after(() => (go({ to: "channel", code }), go(modal)))
    void import("~/shell/rail-menu").then((m) =>
      openMenu.set(
        m.railMenu({ kind: "channel", code }, at, {
          noFolders: true,
          folders: [],
          channels: [],
          save: () => {},
          title: () => tile.title,
          muted: (c) => app.prefs.muted.includes(c),
          setMute: (c, on) => app.actions.setMute(c, null, on),
          read: tile.unread > 0 ? (c) => app.actions.markChannelRead(c, tile.head) : null,
          settings: () => there({ to: "modal", modal: { kind: "channel" } }),
          own: tile.own,
          invite: () => there({ to: "modal", modal: { kind: "invite" } }),
          end: () => there({ to: "modal", modal: { kind: "channel", end: true } }),
        })
      )
    )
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
      <button type="button" className="v2-brand" onClick={() => after(() => go({ to: "home" }))}>
        <span className="v2-brand-mark" aria-hidden="true" />
        <span className="v2-brand-name">{t("v2.brand")}</span>
      </button>
      <div className="v2-side-acts">
        <button type="button" className="v2-side-row" onClick={() => after(() => go({ to: "dialog", dialog: "new-channel" }))}>
          <Icon name="plus" size={14} />
          <span className="v2-side-name">{t("v2.new.channel")}</span>
        </button>
        <button type="button" className="v2-side-row" onClick={() => after(() => go({ to: "dialog", dialog: "join" }))}>
          <Icon name="join" size={14} />
          <span className="v2-side-name">{t("v2.join.title")}</span>
        </button>
        <button type="button" className="v2-side-row" onClick={() => after(() => window.dispatchEvent(new Event(V2_PALETTE)))}>
          <Icon name="search" size={14} />
          <span className="v2-side-name">{t("v2.palette.open")}</span>
          <kbd className="v2-side-key">{keysHint("K")}</kbd>
        </button>
      </div>
      <div className="v2-side-list">
        <button type="button" className={cx("v2-side-head", !current && nav.page === "channel" && "is-current")} onClick={() => after(() => go({ to: "home" }))}>
          {t("v2.channels")}
        </button>
        {cards.length === 0 ? (
          <p className="v2-side-empty">{t("v2.side.none")}</p>
        ) : (
          cards.map((card) => (
            <ChannelRow key={card.code} card={card} on={card.code === current} pick={() => after(() => go({ to: "channel", code: card.code }))} onMenu={(at) => channelMenu(card.code, at)} />
          ))
        )}
      </div>
      <Suspense fallback={null}>
        <SideCards />
      </Suspense>
      <div className="v2-side-foot">
        <button type="button" className={cx("v2-side-row", nav.page === "settings" && "is-current")} onClick={() => after(() => go(nav.page === "settings" ? { to: "back" } : { to: "settings" }))}>
          <Icon name="gear" size={14} />
          <span className="v2-side-name">{t("v2.settings")}</span>
        </button>
      </div>
    </nav>
  )
}

function ChannelRow({ card, on, pick, onMenu }: { card: ProjectCard; on: boolean; pick: () => void; onMenu: (at: { x: number; y: number }) => void }) {
  const state = card.needsYou > 0 ? "needs" : card.working > 0 ? "working" : null
  const count = card.needsYou || card.unread
  return (
    <button
      type="button"
      className={cx("v2-side-row", on && "is-current")}
      aria-current={on ? "page" : undefined}
      onClick={pick}
      onContextMenu={(e) => {
        e.preventDefault()
        const box = e.currentTarget.getBoundingClientRect()
        onMenu({ x: box.left, y: box.bottom + 4 })
      }}
    >
      <span className={cx("v2-dot", state && `is-${state}`)} aria-hidden="true" />
      <span className="v2-side-name">{card.title}</span>
      {count > 0 && <span className={cx("v2-side-count num", card.needsYou > 0 && "is-needs")}>{count}</span>}
    </button>
  )
}
