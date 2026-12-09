import "~/i18n/en/v2"
import "~/styles/v2.css"

import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"

import { Conversation } from "~/chat/conversation"
import { later } from "~/kit/later"
import type { Jump, Older } from "~/chat/search-box"
import { keyRan, onCommand } from "~/kit/commands"
import { dialogOpen, mod } from "~/kit/keys"
import { cx, useLate } from "~/kit/bits"
import { Boundary, Crashed } from "~/kit/boundary"
import { Icon } from "~/kit/icons"
import { LookContext } from "~/kit/look"
import { ago } from "~/kit/time"
import type { Channel, Task } from "~/model"
import { openAsks } from "~/needs/open"
import { useApp, useGo, useNav, useOpenToType } from "~/nav"
import { nickname, Shown, shown } from "~/names"
import { EndsShown, Title } from "~/kit/title"
import { placeName, viewOf, type View } from "~/panes/place"
import type { Broken } from "~/shell/root"
import { opening } from "~/shell/opening"
import { WindowControls } from "~/shell/rail"
import { wordsPlain } from "~/words"
import { t } from "~/i18n/i18n"
import { AgentList, RoutingPanel, shownAgents } from "~/v2/agents"
import { V2_PALETTE } from "~/v2/flag"
import { NoCoordinator } from "~/v2/new-project"
import { SpecsSection } from "~/v2/specs"
import { useTrap } from "~/v2/trap"
import { coordinatorOf, isMainChat, mainChatKeeps, progressOf, projectCards, roomsOf, stateOf, threadsOf, type ProjectCard, type ThreadState } from "~/v2/parts"

const SettingsSheet = later(() => import("~/v2/settings").then((m) => m.SettingsSheet))
const NewProjectSheet = later(() => import("~/v2/new-project").then((m) => m.NewProjectSheet))
const JoinSheet = later(() => import("~/v2/join").then((m) => m.JoinSheet))
const Page = later(() => import("~/panes/page").then((m) => m.Page))
const PanelView = later(() => import("~/shell/panel-view").then((m) => m.PanelView))
const ModalView = later(() => import("~/shell/modal-view").then((m) => m.ModalView))
const SearchBox = later(() => import("~/chat/search-box").then((m) => m.SearchBox))
const OlderView = later(() => import("~/chat/older-view").then((m) => m.OlderView))
const Waiting = later(() => import("~/start/waiting").then((m) => m.Waiting))
const Gone = later(() => import("~/start/gone").then((m) => m.Gone))

const GENERAL = { kind: "room", room: "general" } as const
const WIDE_REM = 67.0625
const RAIL_ID = "v2-rail"
const COLUMN_KEY = "kiwi:v2:column"
const COLUMN = { start: 232, min: 120, max: 440, step: 8, panel: 360 }
const PALETTE_ROWS = 7

const STATE_WORDS: Record<ThreadState, () => string> = {
  needs: () => t("v2.state.needs"),
  working: () => t("v2.state.working"),
  review: () => t("v2.state.review"),
  todo: () => t("v2.state.todo"),
  done: () => t("v2.state.done"),
}

export function V2Shell({ broken }: { broken?: Broken }) {
  const { app, nav } = useApp()
  const go = useGo()
  const find = useFind(app.channel?.code ?? null, nav.visit)
  const wide = useWide()
  const [asked, setAsked] = useState<{ wide: boolean; open: boolean } | null>(null)
  const railOpen = asked?.wide === wide ? asked.open : wide
  const setRailOpen = (open: boolean) => setAsked({ wide, open })
  const [column, setColumn] = useState(storedColumn)
  const channel = app.channel
  const view = channel ? viewOf(nav) : null
  const thread = channel && !view && nav.where.kind === "task" ? channel.tasks.find((k) => k.id === (nav.where as { task: number }).task) : undefined
  const place = channel && !view && !thread && !isMainChat(nav.where)
  const crumb = !channel ? null : thread ? <Title value={thread.title} /> : view || place ? placeName(channel, nav) : null
  const live = !!channel && !channel.waiting && !broken
  const panel = live && !!nav.panel
  const rail = live && (railOpen || panel)
  const offline = useLate(!!channel && channel.connection !== "live", 1000)
  const width = panel ? Math.max(column, COLUMN.panel) : column
  const floating = document.documentElement.dataset["wm"] === "floating"
  return (
    <LookContext value="logos">
      <div className="v2">
        <TopBar
          find={live ? find : null}
          channel={channel ?? null}
          crumb={crumb}
          task={thread}
          railOpen={rail}
          toggleRail={() => (panel ? go({ to: "panel", panel: null }) : setRailOpen(!railOpen))}
          end={floating ? <WindowControls control={app.actions.windowControl} /> : null}
        />
        <div className={cx("v2-workspace", rail && "has-rail")} style={{ "--rail-w": `${width}px` } as CSSProperties}>
          <Boundary resetKey={`${channel?.code ?? "home"}\n${JSON.stringify([nav.where, nav.tab, nav.spec])}`}>
            {broken ? (
              <Plate>
                <Crashed title={t(broken.channel ? "kit.boundary.channel.title" : "kit.boundary.view.title")} sub={t("kit.boundary.retry.sub")}>
                  <button type="button" className="btn is-primary" onClick={broken.retry}>
                    {t("kit.boundary.retry")}
                  </button>
                  {broken.channel && (
                    <button type="button" className="btn" onClick={() => go({ to: "home" })}>
                      {t("kit.boundary.home")}
                    </button>
                  )}
                </Crashed>
              </Plate>
            ) : channel?.waiting ? (
              <Plate>
                <Suspense fallback={null}>
                  <Waiting key={channel.code} channel={channel} />
                </Suspense>
              </Plate>
            ) : !channel ? (
              opening(app, nav) ? (
                <main className="v2-home" />
              ) : app.gone ? (
                <Plate>
                  <Suspense fallback={null}>
                    <Gone gone={app.gone} />
                  </Suspense>
                </Plate>
              ) : (
                <Home />
              )
            ) : (
              <>
                <div className="v2-main">
                  {offline && (
                    <p className="v2-conn" role="status">
                      <span className="v2-dot is-working" aria-hidden="true" />
                      {channel.connection === "connecting" ? t("shell.channel.connecting") : t("shell.channel.reconnecting")}
                    </p>
                  )}
                  {find.older ? (
                    <Canvas>
                      <OlderView channel={channel} older={find.older} onBack={() => find.setOlder(null)} />
                    </Canvas>
                  ) : view ? (
                    <PageView channel={channel} view={view} />
                  ) : thread ? (
                    <ThreadView channel={channel} task={thread} jump={find.jump} />
                  ) : place ? (
                    <PlaceView channel={channel} jump={find.jump} />
                  ) : (
                    <ProjectView channel={channel} jump={find.jump} />
                  )}
                </div>
                {rail && wide && <ColumnGrip width={width} onWidth={setColumn} />}
                {panel ? <PanelColumn channel={channel} over={!wide} /> : rail && <RightPanel channel={channel} here={thread?.id} over={!wide} close={() => setRailOpen(false)} />}
              </>
            )}
          </Boundary>
        </div>
        {nav.page === "settings" && (
          <Suspense fallback={null}>
            <SettingsSheet />
          </Suspense>
        )}
        {nav.dialog === "new-channel" && (
          <Suspense fallback={null}>
            <NewProjectSheet />
          </Suspense>
        )}
        {nav.dialog === "join" && (
          <Suspense fallback={null}>
            <JoinSheet />
          </Suspense>
        )}
        <Palette channel={channel ?? null} />
        {channel && (
          <Suspense fallback={null}>
            <ModalView channel={channel} />
          </Suspense>
        )}
      </div>
    </LookContext>
  )
}

interface Find {
  searching: boolean
  focusAsk: number
  jump: Jump | null
  older: Older | null
  open: () => void
  close: () => void
  setJump: (jump: Jump | null) => void
  setOlder: (older: Older | null) => void
}

function useFind(code: string | null, visit: number): Find {
  const here = `${code ?? ""}:${visit}`
  const [searching, setSearching] = useState(false)
  const [focusAsk, setFocusAsk] = useState(0)
  const [found, setFound] = useState<{ here: string; jump: Jump | null; older: Older | null }>({ here, jump: null, older: null })
  const open = useCallback(() => {
    setSearching(true)
    setFocusAsk((n) => n + 1)
  }, [])
  useEffect(() => {
    if (!code) return
    const onKey = (e: KeyboardEvent) => {
      if (!mod(e) || e.altKey || e.key.toLowerCase() !== "f" || dialogOpen()) return
      e.preventDefault()
      keyRan("find")
      open()
    }
    const stop = onCommand((c) => {
      if (c === "find" && !dialogOpen()) open()
    })
    window.addEventListener("keydown", onKey)
    return () => {
      stop()
      window.removeEventListener("keydown", onKey)
    }
  }, [code, open])
  const mine = found.here === here ? found : { here, jump: null, older: null }
  return {
    searching: searching && !!code,
    focusAsk,
    jump: mine.jump,
    older: mine.older,
    open,
    close: () => setSearching(false),
    setJump: (jump) => setFound({ here, jump, older: jump ? null : mine.older }),
    setOlder: (older) => setFound({ here, jump: mine.jump, older }),
  }
}

function Plate({ children }: { children: ReactNode }) {
  return (
    <main className="v2-home v2-plate">
      <div className="v2-plate-body">{children}</div>
    </main>
  )
}

const clampColumn = (w: number): number => Math.round(Math.min(COLUMN.max, Math.max(COLUMN.min, w)))

function storedColumn(): number {
  const kept = Number(localStorage.getItem(COLUMN_KEY))
  return kept ? clampColumn(kept) : COLUMN.start
}

function ColumnGrip({ width, onWidth }: { width: number; onWidth: (w: number) => void }) {
  const [held, setHeld] = useState<{ x: number; width: number } | null>(null)
  const keep = (w: number) => {
    const next = clampColumn(w)
    onWidth(next)
    localStorage.setItem(COLUMN_KEY, String(next))
  }
  return (
    <div
      className={cx("v2-grip", held && "is-held")}
      role="separator"
      aria-orientation="vertical"
      aria-controls={RAIL_ID}
      aria-label={t("v2.panel.resize")}
      aria-valuemin={COLUMN.min}
      aria-valuemax={COLUMN.max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        setHeld({ x: e.clientX, width })
      }}
      onPointerMove={(e) => {
        if (held) onWidth(clampColumn(held.width + held.x - e.clientX))
      }}
      onPointerUp={(e) => {
        if (held) keep(held.width + held.x - e.clientX)
        setHeld(null)
      }}
      onPointerCancel={() => setHeld(null)}
      onDoubleClick={() => keep(COLUMN.start)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault()
          keep(width + (e.key === "ArrowLeft" ? COLUMN.step : -COLUMN.step))
        }
      }}
    />
  )
}

const isWide = (): boolean => window.innerWidth >= WIDE_REM * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16)

function useWide(): boolean {
  const [wide, setWide] = useState(isWide)
  useEffect(() => {
    const check = () => setWide(isWide())
    const root = new MutationObserver(check)
    root.observe(document.documentElement, { attributes: true })
    window.addEventListener("resize", check)
    return () => {
      root.disconnect()
      window.removeEventListener("resize", check)
    }
  }, [])
  return wide
}

const dismissing: (() => void)[] = []

function escapeTop(e: KeyboardEvent) {
  const top = dismissing.at(-1)
  if (e.key !== "Escape" || e.defaultPrevented || !top) return
  e.preventDefault()
  top()
}

function useEscape(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return
    const mine = () => close()
    dismissing.push(mine)
    if (dismissing.length === 1) window.addEventListener("keydown", escapeTop)
    return () => {
      dismissing.splice(dismissing.indexOf(mine), 1)
      if (!dismissing.length) window.removeEventListener("keydown", escapeTop)
    }
  }, [open, close])
}

function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLElement | null>) {
  useEscape(open, close)
  useEffect(() => {
    if (!open) return
    const down = (e: PointerEvent) => {
      const target = e.target as Element
      if (root.current && !root.current.contains(target) && !target.closest?.(`[aria-controls="${root.current.id}"]`)) close()
    }
    window.addEventListener("pointerdown", down)
    return () => window.removeEventListener("pointerdown", down)
  }, [open, close, root])
}

function BarButton({
  icon,
  label,
  active,
  controls,
  alert,
  onClick,
}: {
  icon: Parameters<typeof Icon>[0]["name"]
  label: string
  active?: boolean
  controls?: string
  alert?: string
  onClick: () => void
}) {
  const said = alert ? `${label} · ${alert}` : label
  return (
    <button type="button" className={cx("v2-bar-btn", active && "is-active")} aria-label={said} title={said} aria-pressed={active} aria-controls={controls} onClick={onClick}>
      <Icon name={icon} size={16} />
      {alert && <span className="v2-dot is-needs v2-bar-alert" aria-hidden="true" />}
    </button>
  )
}

function TopBar({
  channel,
  find,
  crumb,
  task,
  railOpen,
  toggleRail,
  end,
}: {
  channel: Channel | null
  find: Find | null
  crumb: ReactNode
  task: Task | undefined
  railOpen: boolean
  toggleRail: () => void
  end: ReactNode
}) {
  const go = useGo()
  const nav = useNav()
  const { app } = useApp()
  const open = useOpenToType()
  const onSettings = nav.page === "settings"
  const needsYou = channel ? (app.channels.find((c) => c.code === channel.code)?.needsYou ?? 0) : 0
  return (
    <header className="v2-bar">
      <div className="v2-bar-lead">
        <ProjectPicker current={channel} />
        {channel && crumb && (
          <div className="v2-crumb">
            <BarButton icon="back" label={t("v2.back", { name: channel.title })} onClick={() => open(channel.code, GENERAL)} />
            <span className="v2-crumb-title">{crumb}</span>
          </div>
        )}
        {!channel && <BarButton icon="plus" label={t("v2.new.project")} onClick={() => go({ to: "dialog", dialog: "new-channel" })} />}
      </div>
      <div className="v2-bar-tools">
        {channel && find?.searching && (
          <div className="v2-find">
            <Suspense fallback={null}>
              <SearchBox channel={channel} focusAsk={find.focusAsk} onJump={find.setJump} onOlder={find.setOlder} onClose={find.close} />
            </Suspense>
          </div>
        )}
        {task && <Steps task={task} />}
        <BarButton icon="search" label={t("v2.palette.open")} onClick={() => window.dispatchEvent(new Event(V2_PALETTE))} />
        {channel && (
          <BarButton
            icon="sidebar"
            label={t("v2.panel")}
            active={railOpen}
            controls={RAIL_ID}
            {...(!railOpen && needsYou > 0 ? { alert: t("v2.project.needs", { count: needsYou }) } : {})}
            onClick={toggleRail}
          />
        )}
        <BarButton icon="gear" label={t("v2.settings")} active={onSettings} onClick={() => go(onSettings ? { to: "back" } : { to: "settings" })} />
      </div>
      {end}
    </header>
  )
}

function ProjectPicker({ current }: { current: Channel | null }) {
  const { app } = useApp()
  const go = useGo()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useDismiss(open, () => setOpen(false), root)
  const cards = projectCards(app.channels, app.home)
  const others = cards.filter((c) => c.code !== current?.code)
  const name = current?.title ?? t("v2.projects")
  const pick = (card: ProjectCard) => {
    setOpen(false)
    go({ to: "channel", code: card.code })
  }
  return (
    <div className="v2-anchor" ref={root}>
      <button type="button" className={cx("v2-project-btn", open && "is-active")} aria-expanded={open} title={t("v2.switch")} onClick={() => setOpen((was) => !was)}>
        <span className="v2-project-name">{name}</span>
        <Icon name="down" size={12} />
      </button>
      {open && (
        <div className="v2-popover v2-picker-pop">
          <div className="v2-popover-scroll">
            {current && (
              <button
                type="button"
                className="v2-menu-row"
                onClick={() => {
                  setOpen(false)
                  go({ to: "home" })
                }}
              >
                <span className="v2-dot" />
                <span className="v2-grow">{t("v2.projects")}</span>
              </button>
            )}
            {others.map((card) => (
              <button key={card.code} type="button" className="v2-menu-row" onClick={() => pick(card)}>
                <span className={cx("v2-dot", card.needsYou > 0 && "is-needs")} />
                <span className="v2-grow">{card.title}</span>
                {card.needsYou > 0 && <span className="v2-menu-count num">{card.needsYou}</span>}
              </button>
            ))}
          </div>
          <div className="v2-popover-foot">
            {current?.youOwn && (
              <button
                type="button"
                className="v2-menu-row"
                onClick={() => {
                  setOpen(false)
                  go({ to: "modal", modal: { kind: "invite" } })
                }}
              >
                <Icon name="people" size={12} />
                <span className="v2-grow">{t("v2.invite.people")}</span>
              </button>
            )}
            <button
              type="button"
              className="v2-menu-row"
              onClick={() => {
                setOpen(false)
                go({ to: "dialog", dialog: "new-channel" })
              }}
            >
              <Icon name="plus" size={12} />
              <span className="v2-grow">{t("v2.new.project")}</span>
            </button>
            <button
              type="button"
              className="v2-menu-row"
              onClick={() => {
                setOpen(false)
                go({ to: "dialog", dialog: "join" })
              }}
            >
              <Icon name="forward" size={12} />
              <span className="v2-grow">{t("v2.join.title")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function RightPanel({ channel, here, over, close }: { channel: Channel; here: number | undefined; over: boolean; close: () => void }) {
  const open = useOpenToType()
  const go = useGo()
  const nav = useNav()
  const asks = openAsks(channel).length
  const specRooms = new Set((channel.specs ?? []).flatMap((s) => (s.room ? [s.room] : [])))
  const rooms = roomsOf(channel).filter((r) => !specRooms.has(r.id) && !specRooms.has(r.name))
  const leave = (then: () => void) => {
    if (over) close()
    then()
  }
  const root = useRef<HTMLElement>(null)
  useDismiss(over, close, root)
  const [showDone, setShowDone] = useState(false)
  const [showRouting, setShowRouting] = useState(false)
  const { open: live, done } = threadsOf(channel)
  const rows = showDone ? [...live, ...done] : live
  const agents = shownAgents(channel)
  const needs = live.filter((k) => stateOf(k) === "needs").length
  return (
    <aside className="v2-rail" id={RAIL_ID} ref={root} aria-label={t("v2.panel")}>
      {asks > 0 && (
        <button type="button" className={cx("v2-rail-row v2-rail-needs", nav.tab === "needs" && "is-current")} onClick={() => leave(() => go({ to: "tab", tab: "needs" }))}>
          <span className="v2-dot is-needs" />
          <span className="v2-rail-name">{t("v2.state.needs")}</span>
          <span className="v2-rail-count num is-needs">{asks}</span>
        </button>
      )}
      <SpecsSection channel={channel} onPick={() => leave(() => {})} />
      <section className="v2-rail-section">
        <div className="v2-rail-head">
          <h2>{t("v2.threads")}</h2>
          {live.length > 0 && <span className={cx("v2-rail-count", "num", needs > 0 && "is-needs")}>{live.length}</span>}
        </div>
        {rows.length === 0 ? (
          <p className="v2-rail-empty">{t("v2.threads.none")}</p>
        ) : (
          <div className="v2-rail-list">
            {rows.map((task) => {
              const state = stateOf(task)
              const owner = task.owner ? nickname(channel, task.owner) : undefined
              const progress = state === "working" || state === "needs" ? progressOf(task) : null
              return (
                <button key={task.id} type="button" className={cx("v2-rail-row", here === task.id && "is-current")} onClick={() => leave(() => open(channel.code, { kind: "task", task: task.id }))}>
                  <span className={cx("v2-dot", `is-${state}`)} />
                  <span className="v2-rail-text">
                    <span className="v2-rail-name">
                      <Title value={task.title} />
                    </span>
                    <span className={cx("v2-rail-meta", state === "needs" && "is-needs")}>
                      {[STATE_WORDS[state](), progress && `${progress.done}/${progress.count}`, owner].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
        {done.length > 0 && (
          <button type="button" className="v2-rail-more" aria-expanded={showDone} onClick={() => setShowDone((was) => !was)}>
            <span>{t("v2.threads.done", { count: done.length })}</span>
            <Icon name={showDone ? "down" : "chevron"} size={11} />
          </button>
        )}
      </section>

      {rooms.length > 0 && (
        <section className="v2-rail-section">
          <div className="v2-rail-head">
            <h2>{t("v2.rooms")}</h2>
          </div>
          <div className="v2-rail-list">
            {rooms.map((room) => {
              const on = nav.tab === "chat" && nav.where.kind === "room" && nav.where.room === room.id
              return (
                <button key={room.id} type="button" className={cx("v2-rail-row", on && "is-current")} onClick={() => leave(() => open(channel.code, { kind: "room", room: room.id }))}>
                  <span className="v2-rail-hash" aria-hidden="true">
                    #
                  </span>
                  <EndsShown className="v2-rail-name" value={room.name} />
                  {room.mentions + room.unread > 0 && <span className={cx("v2-rail-count num", room.mentions > 0 && "is-needs")}>{room.mentions || room.unread}</span>}
                </button>
              )
            })}
          </div>
        </section>
      )}

      <section className="v2-rail-section">
        <div className="v2-rail-head">
          <h2>{t("v2.agents")}</h2>
          {agents.length > 0 && <span className="v2-rail-count num">{agents.length}</span>}
          <button type="button" className={cx("v2-rail-act", showRouting && "is-active")} title={t("v2.agents.roles")} aria-expanded={showRouting} onClick={() => setShowRouting((was) => !was)}>
            {t("v2.agents.routing")}
          </button>
        </div>
        <AgentList channel={channel} />
        {showRouting && <RoutingPanel channel={channel} />}
      </section>
    </aside>
  )
}

function Steps({ task }: { task: Task }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useDismiss(open, () => setOpen(false), root)
  const steps = task.steps ?? []
  if (!steps.length) return null
  const finished = steps.filter((s) => s.state === "done").length
  return (
    <div className="v2-anchor" ref={root}>
      <button type="button" className={cx("v2-steps-btn", open && "is-active")} aria-expanded={open} onClick={() => setOpen((was) => !was)}>
        <span className="v2-ring" style={{ "--done": `${(finished / steps.length) * 360}deg` } as CSSProperties} />
        <span className="num">{t("v2.thread.steps", { done: finished, count: steps.length })}</span>
      </button>
      {open && (
        <div className="v2-popover v2-steps-pop">
          <ol className="v2-steps">
            {steps.map((s) => (
              <li key={s.id} className={`is-${s.state}`}>
                <span className="v2-step-mark">{s.state === "done" && <Icon name="check" size={10} />}</span>
                <span>
                  <Shown value={s.words} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}

function Home() {
  const { app } = useApp()
  const go = useGo()
  const cards = projectCards(app.channels, app.home)
  return (
    <main className="v2-home">
      <div className="v2-board">
        {cards.length === 0 && (
          <div className="v2-empty">
            <p>{t("v2.projects.empty")}</p>
            <button type="button" className="btn is-primary" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
              <Icon name="plus" size={14} />
              <span>{t("v2.new.project")}</span>
            </button>
            <button type="button" className="v2-link-other" onClick={() => go({ to: "dialog", dialog: "join" })}>
              {t("v2.join.home")}
            </button>
            {app.account && !app.account.devices?.length && (
              <button type="button" className="v2-link-other" onClick={() => app.actions.enrollBegin()}>
                {t("v2.link.other")}
              </button>
            )}
          </div>
        )}
        {cards.map((card) => (
          <button key={card.code} type="button" className="v2-card" onClick={() => go({ to: "channel", code: card.code })}>
            <span className="v2-card-title">{card.title}</span>
            <span className="v2-card-desc">{card.coordinator ? t("v2.project.coordinator", { name: card.coordinator }) : t("v2.project.no.coordinator")}</span>
            <span className="v2-card-foot">
              {card.needsYou > 0 && (
                <span className="v2-card-stat is-needs num">
                  <span className="v2-dot is-needs" />
                  {t("v2.project.needs", { count: card.needsYou })}
                </span>
              )}
              {card.working > 0 && (
                <span className="v2-card-stat num">
                  <span className="v2-dot is-working" />
                  {t("v2.project.working", { count: card.working })}
                </span>
              )}
              <span className="v2-card-time num">{ago(card.last)}</span>
            </span>
          </button>
        ))}
      </div>
    </main>
  )
}

function Canvas({ children }: { children: ReactNode }) {
  return (
    <main className="v2-canvas">
      <div className="v2-chat">
        <Suspense fallback={null}>{children}</Suspense>
      </div>
    </main>
  )
}

function ProjectView({ channel, jump }: { channel: Channel; jump: Jump | null }) {
  const coordinator = coordinatorOf(channel)
  const keep = useMemo(() => mainChatKeeps({ lead: channel.lead, people: channel.people }), [channel.lead, channel.people])
  if (!coordinator)
    return (
      <Canvas>
        <div className="v2-empty">
          <NoCoordinator channel={channel} />
        </div>
      </Canvas>
    )
  const name = shown(coordinator)
  return (
    <Canvas>
      <Conversation channel={channel} jump={jump} keep={keep} quiet placeholder={name === t("v2.agents.coordinator") ? t("v2.message.coordinator.plain") : t("v2.message.coordinator", { name })} />
    </Canvas>
  )
}

function PageView({ channel, view }: { channel: Channel; view: View }) {
  return (
    <main className="v2-canvas v2-page">
      <Suspense fallback={null}>
        <Page channel={channel} view={view} />
      </Suspense>
    </main>
  )
}

function PlaceView({ channel, jump }: { channel: Channel; jump: Jump | null }) {
  const nav = useNav()
  return (
    <Canvas>
      <Conversation key={`${nav.visit}`} channel={channel} jump={jump} quiet />
    </Canvas>
  )
}

function PanelColumn({ channel, over }: { channel: Channel; over: boolean }) {
  const go = useGo()
  const root = useRef<HTMLElement>(null)
  const shut = useCallback(() => go({ to: "panel", panel: null }), [go])
  useDismiss(over, shut, root)
  useEscape(!over, shut)
  return (
    <aside className="v2-rail v2-rail-panel" id={RAIL_ID} ref={root} aria-label={t("v2.panel.details")}>
      <div className="panel">
        <Suspense fallback={null}>
          <PanelView channel={channel} />
        </Suspense>
      </div>
    </aside>
  )
}

function ThreadView({ channel, task, jump }: { channel: Channel; task: Task; jump: Jump | null }) {
  const nav = useNav()
  const owner = task.owner ? channel.people.find((p) => p.name === task.owner) : undefined
  return (
    <Canvas>
      <Conversation key={`${nav.visit}`} channel={channel} jump={jump} quiet placeholder={owner ? t("v2.message.agent", { name: shown(owner) }) : undefined} />
    </Canvas>
  )
}

interface PaletteItem {
  key: string
  group: "threads" | "projects" | "actions"
  title: ReactNode
  text: string
  note?: string
  dot?: string
  icon?: Parameters<typeof Icon>[0]["name"]
  run: () => void
}

function fuzzy(text: string, query: string): number | null {
  const hay = text.toLowerCase()
  const q = query.toLowerCase()
  const at = hay.indexOf(q)
  if (at >= 0) return 1000 - at
  let from = 0
  for (const ch of q) {
    const i = hay.indexOf(ch, from)
    if (i < 0) return null
    from = i + 1
  }
  return 100 - from
}

function usePaletteItems(channel: Channel | null, close: () => void): PaletteItem[] {
  const { app } = useApp()
  const go = useGo()
  const open = useOpenToType()
  const items: PaletteItem[] = []
  if (channel) {
    for (const task of threadsOf(channel).open) {
      const state = stateOf(task)
      items.push({
        key: `t${task.id}`,
        group: "threads",
        title: <Title value={task.title} />,
        text: wordsPlain(task.title, channel.nicknames),
        note: STATE_WORDS[state](),
        dot: state,
        run: () => {
          close()
          open(channel.code, { kind: "task", task: task.id })
        },
      })
    }
  }
  for (const card of projectCards(app.channels, app.home)) {
    items.push({
      key: `p${card.code}`,
      group: "projects",
      title: card.title,
      text: card.title,
      note: ago(card.last),
      dot: card.code === channel?.code ? "current" : card.needsYou > 0 ? "needs" : undefined,
      run: () => {
        close()
        go({ to: "channel", code: card.code })
      },
    })
  }
  if (channel?.youOwn)
    items.push({
      key: "invite",
      group: "actions",
      title: t("v2.invite.people"),
      text: t("v2.invite.people"),
      icon: "people",
      run: () => {
        close()
        go({ to: "modal", modal: { kind: "invite" } })
      },
    })
  items.push(
    {
      key: "new",
      group: "actions",
      title: t("v2.new.project"),
      text: t("v2.new.project"),
      icon: "plus",
      run: () => {
        close()
        go({ to: "dialog", dialog: "new-channel" })
      },
    },
    {
      key: "join",
      group: "actions",
      title: t("v2.join.title"),
      text: t("v2.join.title"),
      icon: "forward",
      run: () => {
        close()
        go({ to: "dialog", dialog: "join" })
      },
    },
    {
      key: "home",
      group: "actions",
      title: t("v2.projects"),
      text: t("v2.projects"),
      icon: "folder",
      run: () => {
        close()
        go({ to: "home" })
      },
    },
    {
      key: "settings",
      group: "actions",
      title: t("v2.settings"),
      text: t("v2.settings"),
      icon: "gear",
      run: () => {
        close()
        go({ to: "settings" })
      },
    }
  )
  return items
}

const GROUP_WORDS: Record<PaletteItem["group"], () => string> = {
  threads: () => t("v2.threads"),
  projects: () => t("v2.projects"),
  actions: () => t("v2.palette.actions"),
}

function Palette({ channel }: { channel: Channel | null }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault()
        e.stopImmediatePropagation()
        setOpen((was) => !was)
      }
    }
    const show = () => setOpen(true)
    window.addEventListener("keydown", key, true)
    window.addEventListener(V2_PALETTE, show)
    return () => {
      window.removeEventListener("keydown", key, true)
      window.removeEventListener(V2_PALETTE, show)
    }
  }, [])
  if (!open) return null
  return <PaletteSheet channel={channel} close={() => setOpen(false)} />
}

function PaletteSheet({ channel, close }: { channel: Channel | null; close: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  useTrap(box)
  const [query, setQuery] = useState("")
  const [pick, setPick] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const all = usePaletteItems(channel, close)
  const q = query.trim()
  const shownItems = q
    ? all
        .map((item, i) => ({ item, i, score: fuzzy(`${item.text} ${item.note ?? ""}`, q) }))
        .filter((x): x is { item: PaletteItem; i: number; score: number } => x.score !== null)
        .sort((a, b) => (a.item.group === b.item.group ? b.score - a.score || a.i - b.i : a.i - b.i))
        .map((x) => x.item)
    : all
  const at = shownItems.length ? Math.min(Math.max(pick, 0), shownItems.length - 1) : 0
  useEffect(() => {
    list.current?.querySelector(`[data-row="${at}"]`)?.scrollIntoView({ block: "nearest" })
  }, [at])
  const keys = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setPick(at + 1 >= shownItems.length ? 0 : at + 1)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setPick(at - 1 < 0 ? shownItems.length - 1 : at - 1)
    } else if (e.key === "Enter") {
      e.preventDefault()
      shownItems[at]?.run()
    } else if (e.key === "Escape") {
      e.preventDefault()
      close()
    }
  }
  return (
    <div className="v2-scrim" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="v2-palette" ref={box} role="dialog" aria-modal="true" aria-label={t("v2.palette.open")}>
        <label className="v2-palette-search">
          <Icon name="search" size={15} />
          <input
            autoFocus
            value={query}
            placeholder={t("v2.palette.search")}
            aria-label={t("v2.palette.search")}
            onChange={(e) => {
              setQuery(e.target.value)
              setPick(0)
            }}
            onKeyDown={keys}
          />
        </label>
        {shownItems.length === 0 ? (
          <p className="v2-palette-none">{t("v2.palette.none")}</p>
        ) : (
          <div className="v2-palette-list" ref={list} role="listbox" style={{ "--rows": Math.min(shownItems.length, PALETTE_ROWS) } as CSSProperties}>
            {shownItems.map((item, i) => {
              const head = i === 0 || shownItems[i - 1]?.group !== item.group ? GROUP_WORDS[item.group]() : null
              return (
                <div key={item.key} className="v2-palette-block">
                  {head && <p className="v2-palette-head">{head}</p>}
                  <button type="button" role="option" aria-selected={i === at} data-row={i} className={cx("v2-palette-row", i === at && "is-on")} onMouseMove={() => setPick(i)} onClick={item.run}>
                    <span className="v2-palette-slot">{item.icon ? <Icon name={item.icon} size={14} /> : <span className={cx("v2-dot", item.dot && `is-${item.dot}`)} />}</span>
                    <span className="v2-grow">{item.title}</span>
                    {item.note && <span className="v2-palette-note num">{item.note}</span>}
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
