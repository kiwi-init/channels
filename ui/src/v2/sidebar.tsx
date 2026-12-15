import { Suspense, useCallback, useEffect, useRef, useState } from "react"
import { bridge } from "@kiwi/secrets/secrets.ts"

import { t } from "~/i18n/i18n"
import { cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { keysHint, onMac } from "~/kit/keys"
import { later } from "~/kit/later"
import { openMenu } from "~/kit/menu-open"
import { haptic } from "~/kit/haptic"
import { UNDO_HOLD_MS } from "~/kit/hold"
import { announce } from "~/kit/toasts"
import { useApp, useGo, useNav } from "~/nav"
import { useDismiss } from "~/v2/dismiss"
import { V2_PALETTE } from "~/v2/flag"
import { askedTiles, projectCards, sideLabel, type ProjectCard } from "~/v2/parts"

const SideCards = later(() => import("~/shell/updates").then((m) => m.SideCards))

const SIDE_KEY = "kiwi:v2:side"

const SIDE_ID = "v2-side"

const KEYS_AFTER_MS = 450

export const modAlone = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">, mac: boolean = onMac()): boolean =>
  e.key === (mac ? "Meta" : "Control") && !e.altKey && !e.shiftKey && (mac ? !e.ctrlKey : !e.metaKey)

function useModHeld(on: boolean): boolean {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (!on) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      clearTimeout(timer)
      timer = undefined
      setHeld(false)
    }
    const down = (e: KeyboardEvent) => {
      if (!modAlone(e)) return stop()
      if (!e.repeat && timer === undefined) timer = setTimeout(() => setHeld(true), KEYS_AFTER_MS)
    }
    window.addEventListener("keydown", down, true)
    window.addEventListener("keyup", stop, true)
    window.addEventListener("pointerdown", stop, true)
    window.addEventListener("blur", stop)
    return () => {
      stop()
      window.removeEventListener("keydown", down, true)
      window.removeEventListener("keyup", stop, true)
      window.removeEventListener("pointerdown", stop, true)
      window.removeEventListener("blur", stop)
    }
  }, [on])
  return held
}

function useReadLater(commit: (code: string) => void): { held: ReadonlySet<string>; read: (codes: string[]) => void } {
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set())
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const all = timers.current
    return () => all.forEach((timer) => clearTimeout(timer))
  }, [])
  const read = useCallback(
    (codes: string[]) => {
      if (!codes.length) return
      haptic("generic")
      setHeld((was) => new Set([...was, ...codes]))
      for (const code of codes) {
        timers.current.set(
          code,
          setTimeout(() => {
            timers.current.delete(code)
            commit(code)
            setHeld((was) => new Set([...was].filter((c) => c !== code)))
          }, UNDO_HOLD_MS)
        )
      }
      const undo = () => {
        for (const code of codes) {
          clearTimeout(timers.current.get(code))
          timers.current.delete(code)
        }
        setHeld((was) => new Set([...was].filter((c) => !codes.includes(c))))
      }
      announce(codes.length === 1 ? t("v2.side.read.one") : t("v2.side.read.many", { count: codes.length }), "info", { label: t("v2.lead.undo"), run: undo })
    },
    [commit]
  )
  return { held, read }
}

export function useSide(wide: boolean): { open: boolean; set: (open: boolean) => void } {
  const [kept, setKept] = useState<boolean | null>(keptSide)
  const [narrow, setNarrow] = useState<{ wide: boolean; open: boolean }>({ wide, open: false })
  const open = wide ? (kept ?? true) : narrow.wide === wide && narrow.open
  const set = (next: boolean) => {
    if (!wide) return setNarrow({ wide, open: next })
    setKept(next)
    try {
      localStorage.setItem(SIDE_KEY, next ? "1" : "0")
    } catch {
      // Storage can be off: the sidebar still opens and closes, it just isn't remembered for the next launch.
    }
  }
  return { open, set }
}

function keptSide(): boolean | null {
  try {
    const was = localStorage.getItem(SIDE_KEY)
    return was === null ? null : was === "1"
  } catch {
    // Storage can be off: the sidebar starts as it does on a first launch.
    return null
  }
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
  const all = projectCards(app.channels, app.home)
  const asked = askedTiles(app.channels)
  const current = nav.page === "channel" ? nav.channel : null
  const commitRead = useCallback(
    (code: string) => {
      const tile = app.channels.find((c) => c.code === code)
      if (tile) app.actions.markChannelRead(code, tile.head)
    },
    [app]
  )
  const later = useReadLater(commitRead)
  const cards = all.map((card) => (later.held.has(card.code) ? { ...card, unread: 0 } : card))
  const unread = cards.filter((card) => card.unread > 0 && card.needsYou === 0 && card.code !== current).map((card) => card.code)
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
  useDismiss(over, close, root)
  const numbered = !!bridge() || import.meta.env.DEV
  const showKeys = useModHeld(numbered)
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
        <div className="v2-side-headrow">
          <button type="button" className={cx("v2-side-head", !current && nav.page === "channel" && "is-current")} onClick={() => after(() => go({ to: "home" }))}>
            {t("v2.channels")}
          </button>
          {unread.length > 1 && (
            <button type="button" className="v2-side-allread" onClick={() => later.read(unread)}>
              <Icon name="check" size={11} />
              {t("v2.side.read.all")}
            </button>
          )}
        </div>
        {cards.length === 0 && asked.length === 0 ? (
          <p className="v2-side-empty">{t("v2.side.none")}</p>
        ) : (
          cards.map((card, i) => (
            <ChannelRow
              key={card.code}
              card={card}
              keys={numbered && i < 9 ? { hint: keysHint(String(i + 1)), aria: `${onMac() ? "Meta" : "Control"}+${i + 1}`, shown: showKeys } : null}
              on={card.code === current}
              pick={() => after(() => go({ to: "channel", code: card.code }))}
              onMenu={(at) => channelMenu(card.code, at)}
              onRead={card.unread > 0 && card.needsYou === 0 ? () => later.read([card.code]) : null}
            />
          ))
        )}
        {asked.map((tile) => (
          <button
            key={tile.code}
            type="button"
            className={cx("v2-side-row is-asked", tile.code === current && "is-current")}
            aria-current={tile.code === current ? "page" : undefined}
            onClick={() => after(() => go({ to: "channel", code: tile.code }))}
          >
            <span className="v2-dot is-asked" aria-hidden="true" />
            <span className="v2-side-name">{tile.title}</span>
            <span className="v2-side-wait">{t("v2.join.waiting")}</span>
          </button>
        ))}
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

function ChannelRow({
  card,
  keys,
  on,
  pick,
  onMenu,
  onRead,
}: {
  card: ProjectCard
  keys: { hint: string; aria: string; shown: boolean } | null
  on: boolean
  pick: () => void
  onMenu: (at: { x: number; y: number }) => void
  onRead: (() => void) | null
}) {
  const state = card.needsYou > 0 ? "needs" : card.working > 0 ? "working" : card.lead === "off" ? "off" : null
  const count = card.needsYou || card.unread
  return (
    <div className={cx("v2-side-item", onRead && "can-read")}>
      <button
        type="button"
        className={cx("v2-side-row", on && "is-current")}
        aria-current={on ? "page" : undefined}
        aria-label={sideLabel(card)}
        aria-keyshortcuts={keys?.aria}
        onClick={pick}
        onContextMenu={(e) => {
          e.preventDefault()
          const box = e.currentTarget.getBoundingClientRect()
          onMenu({ x: box.left, y: box.bottom + 4 })
        }}
      >
        <span className={cx("v2-dot", state && `is-${state}`)} aria-hidden="true" title={state === "off" && card.coordinator ? t("v2.lead.side.off", { name: card.coordinator }) : undefined} />
        <span className="v2-side-name">{card.title}</span>
        {keys?.shown ? (
          <kbd className="v2-side-num" aria-hidden="true">
            {keys.hint}
          </kbd>
        ) : (
          count > 0 && <span className={cx("v2-side-count num", card.needsYou > 0 && "is-needs")}>{count}</span>
        )}
      </button>
      {onRead && (
        <button type="button" className="v2-side-read" aria-label={t("v2.side.read", { name: card.title })} title={t("v2.side.read", { name: card.title })} onClick={onRead}>
          <Icon name="check" size={12} />
        </button>
      )}
    </div>
  )
}
