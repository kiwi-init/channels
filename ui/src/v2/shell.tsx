import "~/i18n/en/shell-view"
import "~/i18n/en/chat-view"
import "~/i18n/en/kit-view"
import "~/i18n/en/chat-later"
import "~/i18n/en/v2"
import "~/styles/v2.css"

import { type CSSProperties, type ReactNode, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { flushSync } from "react-dom"

import { Conversation, shows, type Also } from "~/chat/conversation"
import type { Draft } from "~/chat/composer"
import { Detour } from "~/chat/local-note"
import { later } from "~/kit/later"
import type { Jump, Older } from "~/chat/search-box"
import { channelOf, keyRan, onCommand } from "~/kit/commands"
import { dialogOpen, mod } from "~/kit/keys"
import { columnAt, columnKey, dragColumn, fitColumn, keepColumn, shownWidth, storedColumn, type ColumnLimits, type ColumnSize } from "~/v2/column"
import { RailIcons } from "~/v2/rail-icons"
import { cx, Loading, useLate } from "~/kit/bits"
import { Boundary, Crashed } from "~/kit/boundary"
import { sayLost } from "~/kit/held"
import { haptic } from "~/kit/haptic"
import { holdStill } from "~/kit/hold-still"
import { announce } from "~/kit/toasts"
import { Icon } from "~/kit/icons"
import { LookContext } from "~/kit/look"
import { ago, useNow } from "~/kit/time"
import type { Channel, Message, Person, Task, Where } from "~/model"
import { openAsks } from "~/needs/open"
import { type Nav, sameWhere, useActions, useApp, useGo, useNav, useNicknames, useOpenToType } from "~/nav"
import { whereKey } from "~/places"
import { nickname, seatRoot, Shown, shown } from "~/names"
import { Title } from "~/kit/title"
import { placeName, viewOf, type View } from "~/panes/place"
import type { Broken } from "~/shell/root"
import { opening } from "~/shell/opening"
import { WindowControls } from "~/shell/window-controls"
import { isSideKey } from "~/shell/side"
import { useWantedJump } from "~/shell/wanted-jump"
import { t } from "~/i18n/i18n"
import { AgentList, shownAgents } from "~/v2/agents"
import { AsideList, UnmadeList } from "~/v2/aside-list"
import { useAppCan } from "~/live/app-can"
import { AgentSession } from "~/v2/agent-rows"
import { agentAlso, agentAt, chatOf, placesIn } from "~/v2/lead-place"
import { leadDirect } from "~/v2/one-place"
import type { Said } from "~/v2/session-rows"
import { useShown } from "~/live/shown"
import { useStepKeys } from "~/v2/step-keys"
import { bridge } from "@kiwi/secrets/secrets.ts"
import { GithubRow, PeopleSection } from "~/v2/people"
import { PALETTE_TOGGLE, V2_PALETTE } from "~/v2/palette-call"
import { LeadChip } from "~/v2/lead-chip"
import { NeedsDrawer } from "~/v2/needs-drawer"
import { useFirstAsk } from "~/v2/first-ask"
import { SpecsSection } from "~/v2/specs"
import { deleteWithUndo } from "~/chat/editing"
import { Deck } from "~/v2/deck"
import { useDismiss, useEscape } from "~/v2/dismiss"
import { BASE_TITLE, titleName } from "~/kit/window-title"
import { type CoordinatorSeat, askedTiles, coordinatorSeat, gripKey, hasChat, isLeadChat, leadChatKeeps, letInStep, projectCards, wantsLead, windowTitle } from "~/v2/parts"
import { wordsPlain } from "~/words"
import { walkRows } from "~/v2/arrows"
import { CrashedBar, CrashedSheet, CrashedSide, SheetGuard } from "~/v2/guards"
import { HistoryArrows } from "~/v2/history"
import { SideToggle } from "~/v2/side-toggle"
import { Sidebar, useSide } from "~/v2/sidebar"

import { useCatchUp } from "~/v2/unsaved-sections"
const ChannelSheet = later(() => import("~/v2/channel-sheet").then((m) => m.ChannelSheet))
const SpecsPage = later(() => import("~/v2/specs-page").then((m) => m.SpecsPage))
const SpecPage = later(() => import("~/specs/page").then((m) => m.SpecPage))
const SettingsSheet = later(() => import("~/v2/settings").then((m) => m.SettingsSheet))
const NewProjectSheet = later(() => import("~/v2/new-project").then((m) => m.NewProjectSheet))
const NoCoordinator = later(() => import("~/v2/new-project").then((m) => m.NoCoordinator))
const StartCard = later(() => import("~/v2/new-project").then((m) => m.StartCard))
const JoinSheet = later(() => import("~/v2/join").then((m) => m.JoinSheet))
const Page = later(() => import("~/panes/page").then((m) => m.Page))
const PanelView = later(() => import("~/shell/panel-view").then((m) => m.PanelView))
const ModalView = later(() => import("~/shell/modal-view").then((m) => m.ModalView))
const SearchBox = later(() => import("~/chat/search-box").then((m) => m.SearchBox))
const OlderView = later(() => import("~/chat/older-view").then((m) => m.OlderView))
const Waiting = later(() => import("~/start/waiting").then((m) => m.Waiting))
const PaletteSheet = later(() => import("~/v2/palette").then((m) => m.PaletteSheet))
const AgentGap = later(() => import("~/v2/agent-gap").then((m) => m.AgentGap))
const Gone = later(() => import("~/start/gone").then((m) => m.Gone))

const GENERAL = { kind: "room", room: "general" } as const
const AGES_TICK_MS = 30_000
const WIDE_REM = 67.0625
const RAIL_ID = "v2-rail"
const PANEL_MIN = 360

export function V2Shell({ broken }: { broken?: Broken }) {
  const { app, nav } = useApp()
  const go = useGo()
  const find = useFind(app.channel?.code ?? null, nav)
  const { wide, px } = useRoom()
  const [asked, setAsked] = useState<{ wide: boolean; open: boolean } | null>(null)
  const railOpen = asked?.wide === wide ? asked.open : wide
  const setRailOpen = (open: boolean) => setAsked({ wide, open })
  const [kept, setKept] = useState(storedColumn)
  const [dragged, setDragged] = useState<ColumnSize | null>(null)
  const channel = app.channel
  useCatchUp(channel)
  const jumped = find.jump?.m
  if (jumped && (nav.tab !== "chat" || !sameWhere(chatOf(channel, jumped), nav.where))) find.setJump(null)
  const activeJump = useWantedJump(channel ?? null, find.jump, find.setJump, (m) => chatOf(channel, m))
  const view = channel ? viewOf(nav) : null
  const thread = channel && !view && nav.where.kind === "task" ? channel.tasks.find((k) => k.id === (nav.where as { task: number }).task) : undefined
  const place = channel && !view && !thread && !isLeadChat(nav.where)
  const crumb = !channel ? null : thread ? (
    <Title value={thread.title} />
  ) : !view && dmAgent(channel, nav) ? (
    shown(dmAgent(channel, nav)!)
  ) : nav.tab === "chat" && nav.where.kind === "dm" ? (
    nickname(channel, nav.where.with)
  ) : view?.kind === "specs" ? (
    t("v2.board")
  ) : view || place ? (
    placeName(channel, nav)
  ) : null
  const live = !!channel && !channel.waiting && !broken
  const panel = live && !!nav.panel
  const rail = live && (railOpen || panel)
  const offline = useLate(!!channel && channel.connection !== "live", 1000)
  const limits = useMemo(() => {
    const at = columnAt(px)
    return panel ? { ...at, min: PANEL_MIN } : at
  }, [px, panel])
  const size = dragged ?? { icons: kept.icons && wide && !panel, width: fitColumn(kept.width, limits) }
  const icons = size.icons
  const width = shownWidth(size, limits)
  const setColumn = (to: ColumnSize) => {
    const next = panel ? { ...to, icons: kept.icons } : to
    setKept(next)
    keepColumn(next)
  }
  const floating = document.documentElement.dataset["wm"] === "floating"
  const controls = floating ? <WindowControls control={app.actions.windowControl} /> : null
  const spot = `${channel?.code ?? "home"}\n${JSON.stringify([nav.where, nav.tab, nav.spec])}`
  const closeDialog = () => go({ to: "dialog", dialog: null })
  const closeModal = () => go({ to: "modal", modal: null })
  const side = useSide(wide)
  const closeSide = useCallback(() => side.set(false), [side])
  const channelModal = nav.modal?.kind === "channel" ? nav.modal : null
  const [needsAt, setNeedsAt] = useState<string | null>(null)
  const needsOpen = !!channel && live && needsAt === channel.code
  const closeNeeds = useCallback(() => setNeedsAt(null), [])
  const toggleNeeds = () => setNeedsAt(needsOpen || !channel ? null : channel.code)
  useLetIn(channel)
  useStepKeys()
  const nicks = useNicknames()
  useWindowTitle(windowTitle([thread ? wordsPlain(thread.title, nicks) : typeof crumb === "string" ? crumb : null, channel?.title], BASE_TITLE))
  useMenuKeys(side)
  const remove = app.actions.deleteMessage
  useEffect(() => {
    deleteWithUndo(remove)
    return () => deleteWithUndo(null)
  }, [remove])
  return (
    <LookContext value="logos">
      <div className={cx("v2", side.open && wide && "has-side")}>
        {side.open && (
          <Boundary
            resetKey={spot}
            frame={(crashed) => (
              <CrashedSide over={!wide} close={closeSide}>
                {crashed}
              </CrashedSide>
            )}
          >
            <Sidebar over={!wide} close={closeSide} onToggle={closeSide} />
          </Boundary>
        )}
        <div className="v2-body" style={{ "--rail-w": `${width}px` } as CSSProperties}>
          <Boundary resetKey={spot} frame={(_, retry, again) => <CrashedBar sideOpen={side.open} openSide={() => side.set(true)} retry={retry} again={again} end={controls} />}>
            <TopBar
              sideOpen={side.open}
              openSide={() => side.set(true)}
              find={live ? find : null}
              channel={channel ?? null}
              live={live}
              crumb={crumb}
              task={thread}
              railOpen={rail}
              agentsShown={rail && !panel && !icons}
              toggleRail={() => (panel ? go({ to: "panel", panel: null }) : setRailOpen(!railOpen))}
              needsOpen={needsOpen}
              toggleNeeds={toggleNeeds}
              end={controls}
            />
          </Boundary>
          <div className={cx("v2-workspace", rail && "has-rail")}>
            <Boundary resetKey={spot} onCrash={sayLost}>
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
                      <Gone gone={app.gone} aside />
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
                        <OlderView channel={channel} older={find.older} places={placesIn(channel)} onBack={() => find.setOlder(null)} />
                      </Canvas>
                    ) : view ? (
                      <PageView channel={channel} view={view} />
                    ) : thread ? (
                      <ThreadView channel={channel} task={thread} jump={activeJump} />
                    ) : place ? (
                      <PlaceView channel={channel} jump={activeJump} />
                    ) : (
                      <LeadView channel={channel} jump={activeJump} />
                    )}
                    {needsOpen && <NeedsDrawer key={channel.code} channel={channel} onClose={closeNeeds} />}
                  </div>
                  {rail && wide && (
                    <ColumnGrip
                      key={panel ? "details" : "list"}
                      size={size}
                      limits={limits}
                      onLive={setDragged}
                      onKeep={setColumn}
                      onFold={panel ? () => go({ to: "panel", panel: null }) : undefined}
                    />
                  )}
                  {panel ? (
                    <PanelColumn channel={channel} over={!wide} />
                  ) : rail && icons ? (
                    <RailIcons id={RAIL_ID} channel={channel} needsOpen={needsOpen} toggleNeeds={toggleNeeds} />
                  ) : (
                    rail && <RightPanel key={channel.code} channel={channel} over={!wide} close={() => setRailOpen(false)} needsOpen={needsOpen} toggleNeeds={toggleNeeds} />
                  )}
                </>
              )}
            </Boundary>
          </div>
        </div>
        {nav.page === "settings" && (
          <SheetGuard close={() => go({ to: "back" })}>
            <SettingsSheet />
          </SheetGuard>
        )}
        {nav.dialog === "new-channel" && (
          <SheetGuard close={closeDialog}>
            <NewProjectSheet />
          </SheetGuard>
        )}
        {nav.dialog === "join" && (
          <SheetGuard key={nav.invited} close={closeDialog}>
            <JoinSheet />
          </SheetGuard>
        )}
        <Palette channel={channel ?? null} onSearch={live ? find.open : null} />
        {channel && channelModal && (
          <SheetGuard key={JSON.stringify([channel.code, channelModal.tab, channelModal.end])} close={closeModal}>
            <ChannelSheet channel={channel} tab={channelModal.tab} end={channelModal.end} onClose={closeModal} />
          </SheetGuard>
        )}
        {channel && nav.modal && !channelModal && (
          <SheetGuard key={JSON.stringify(nav.modal)} close={closeModal}>
            <ModalView channel={channel} frame={(crashed) => <CrashedSheet close={closeModal}>{crashed}</CrashedSheet>} />
          </SheetGuard>
        )}
      </div>
    </LookContext>
  )
}

interface Find {
  searching: boolean
  focusAsk: number
  seed: string
  jump: Jump | null
  older: Older | null
  open: (query?: string) => void
  close: () => void
  setJump: (jump: Jump | null) => void
  setOlder: (older: Older | null) => void
}

function useFind(code: string | null, nav: Nav): Find {
  const here = `${code ?? ""}:${nav.visit}`
  const place = [here, whereKey(nav.where), nav.tab, nav.spec].join(" ")
  const [searching, setSearching] = useState(false)
  const [seed, setSeed] = useState("")
  const [at, setAt] = useState(code)
  if (at !== code) {
    setAt(code)
    setSearching(false)
    setSeed("")
  }
  const [focusAsk, setFocusAsk] = useState(0)
  const [found, setFound] = useState<{ here: string; jump: Jump | null }>({ here, jump: null })
  if (found.here !== here) setFound({ here, jump: null })
  const [stretch, setStretch] = useState<{ place: string; older: Older } | null>(null)
  if (stretch && stretch.place !== place) setStretch(null)
  const open = useCallback((query = "") => {
    setSeed(query)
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
  return {
    searching: searching && !!code,
    focusAsk,
    seed,
    jump: found.jump,
    older: stretch?.place === place ? stretch.older : null,
    open,
    close: () => setSearching(false),
    setJump: (jump) => {
      setFound({ here, jump })
      if (jump) setStretch(null)
    },
    setOlder: (older) => setStretch(older && { place, older }),
  }
}

function Plate({ children }: { children: ReactNode }) {
  return (
    <main className="v2-home v2-plate">
      <div className="v2-plate-body">{children}</div>
    </main>
  )
}

function ColumnGrip({
  size,
  limits,
  onLive,
  onKeep,
  onFold,
}: {
  size: ColumnSize
  limits: ColumnLimits
  onLive: (size: ColumnSize | null) => void
  onKeep: (size: ColumnSize) => void
  onFold?: (() => void) | undefined
}) {
  const drag = useRef<{ x: number; from: ColumnSize; icons: boolean; body: HTMLElement | null } | null>(null)
  const [held, setHeld] = useState<{ icons: boolean } | null>(null)
  const show = (body: HTMLElement | null, to: ColumnSize) => body?.style.setProperty("--rail-w", `${shownWidth(to, limits)}px`)
  const drawn = (to: ColumnSize): ColumnSize => (onFold && to.icons ? { icons: false, width: limits.min } : to)
  const cancel = () => {
    const g = drag.current
    if (!g) return
    drag.current = null
    show(g.body, g.from)
    onLive(null)
    setHeld(null)
  }
  useEffect(() => () => onLive(null), [onLive])
  const narrowest = onFold ? limits.min : limits.icons
  return (
    <div
      className={cx("v2-grip", held && "is-held", onFold && held?.icons && "is-folding")}
      role="separator"
      aria-orientation="vertical"
      aria-controls={RAIL_ID}
      aria-label={t("v2.panel.resize")}
      aria-valuemin={narrowest}
      aria-valuemax={limits.max}
      aria-valuenow={shownWidth(size, limits)}
      aria-valuetext={size.icons ? t("v2.icons.only") : undefined}
      tabIndex={0}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        holdStill(e)
        drag.current = { x: e.clientX, from: size, icons: size.icons, body: e.currentTarget.closest<HTMLElement>(".v2-body") }
        setHeld({ icons: size.icons })
      }}
      onPointerMove={(e) => {
        const g = drag.current
        if (!g) return
        const to = dragColumn(g.from, g.x - e.clientX, limits)
        if (to.icons !== g.icons) {
          haptic("alignment")
          g.icons = to.icons
          setHeld({ icons: to.icons })
          if (!onFold) onLive(to)
        }
        show(g.body, drawn(to))
      }}
      onPointerUp={(e) => {
        const g = drag.current
        if (!g) return
        drag.current = null
        setHeld(null)
        onLive(null)
        const to = dragColumn(g.from, g.x - e.clientX, limits)
        if (onFold && to.icons) {
          show(g.body, g.from)
          return onFold()
        }
        show(g.body, to)
        if (to !== g.from) onKeep(to)
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onDoubleClick={() => onKeep({ icons: false, width: size.icons ? size.width : limits.start })}
      onKeyDown={(e) => {
        const next = onFold ? gripKey(e.key, size.width, limits) : columnKey(e.key, size, limits)
        if (next === null) return
        e.preventDefault()
        if (next === "fold") {
          document.querySelector<HTMLElement>(`.v2-bar [aria-controls="${RAIL_ID}"]`)?.focus()
          return onFold?.()
        }
        const to = typeof next === "number" ? { icons: false, width: next } : next
        if (to.icons !== size.icons || to.width !== size.width) onKeep(to)
      }}
    />
  )
}

const rootPx = (): number => parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
const textScale = (): string => document.documentElement.style.getPropertyValue("--text-scale")

function useRoom(): { wide: boolean; px: number } {
  const [root, setRoot] = useState(rootPx)
  const [wide, setWide] = useState(() => window.innerWidth >= WIDE_REM * rootPx())
  useEffect(() => {
    let px = rootPx()
    let scale = textScale()
    const check = () => {
      setRoot(px)
      setWide(window.innerWidth >= WIDE_REM * px)
    }
    const sized = new MutationObserver(() => {
      if (textScale() === scale) return
      scale = textScale()
      px = rootPx()
      check()
    })
    const resized = () => flushSync(check)
    sized.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] })
    window.addEventListener("resize", resized)
    check()
    return () => {
      sized.disconnect()
      window.removeEventListener("resize", resized)
    }
  }, [])
  return { wide, px: root }
}

function BarButton({
  icon,
  className,
  label,
  active,
  controls,
  onClick,
}: {
  icon: Parameters<typeof Icon>[0]["name"]
  className?: string
  label: string
  active?: boolean
  controls?: string
  onClick: () => void
}) {
  return (
    <button type="button" className={cx("v2-bar-btn", className, active && "is-active")} aria-label={label} title={label} aria-pressed={active} aria-controls={controls} onClick={onClick}>
      <Icon name={icon} size={16} />
    </button>
  )
}

function useWindowTitle(title: string) {
  useEffect(() => {
    titleName(title)
  }, [title])
  useEffect(() => () => titleName(BASE_TITLE), [])
}

function useMenuKeys(side: { open: boolean; set: (open: boolean) => void }) {
  const { app } = useApp()
  const open = useOpenToType()
  const toggle = useEffectEvent(() => side.set(!side.open))
  const pick = useEffectEvent((n: number) => {
    const card = projectCards(app.channels, app.home, app.channel)[n - 1]
    if (card) open(card.code)
  })
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isSideKey(e) || dialogOpen()) return
      e.preventDefault()
      keyRan("sidebar")
      toggle()
    }
    const stop = onCommand((c) => {
      if (dialogOpen()) return
      const n = channelOf(c)
      if (n) pick(n)
      else if (c === "sidebar") toggle()
    })
    window.addEventListener("keydown", onKey)
    return () => {
      stop()
      window.removeEventListener("keydown", onKey)
    }
  }, [])
}

function useLetIn(channel: Channel | null) {
  const asked = useRef<string | null>(null)
  const code = channel?.code ?? null
  const waiting = channel?.waiting
  const title = channel?.title ?? ""
  useEffect(() => {
    const step = letInStep(asked.current, code ? { code, waiting } : null)
    asked.current = step.asked
    if (!step.joined) return
    haptic("levelChange")
    announce(t("v2.join.in", { name: title }))
  }, [code, waiting, title])
}

function TopBar({
  sideOpen,
  openSide,
  channel,
  live,
  find,
  crumb,
  task,
  railOpen,
  agentsShown,
  toggleRail,
  needsOpen,
  toggleNeeds,
  end,
}: {
  sideOpen: boolean
  openSide: () => void
  channel: Channel | null
  live: boolean
  find: Find | null
  crumb: ReactNode
  task: Task | undefined
  railOpen: boolean
  agentsShown: boolean
  toggleRail: () => void
  needsOpen: boolean
  toggleNeeds: () => void
  end: ReactNode
}) {
  const go = useGo()
  const nav = useNav()
  const open = useOpenToType()
  const needsYou = channel && live ? openAsks(channel).length : 0
  return (
    <header className="v2-bar">
      <div className="v2-bar-lead">
        {!sideOpen && <SideToggle open={false} onToggle={openSide} />}
        {!sideOpen && <HistoryArrows />}
        {channel &&
          (crumb ? (
            <button type="button" className="v2-bar-title is-parent" title={t("v2.back", { name: channel.title })} onClick={() => open(channel.code, GENERAL)}>
              {channel.title}
            </button>
          ) : (
            <h1 className="v2-bar-title is-here" aria-current="page">
              {channel.title}
            </h1>
          ))}
        {channel && crumb && (
          <div className="v2-crumb">
            <span className="v2-crumb-sep" aria-hidden="true">
              /
            </span>
            {nav.tab === "specs" ? <span className="v2-crumb-title">{crumb}</span> : <h1 className="v2-crumb-title">{crumb}</h1>}
          </div>
        )}
        {channel && crumb && <LeadChip channel={channel} agent={dmAgent(channel, nav)} listed={agentsShown} />}
      </div>
      <div className="v2-bar-tools">
        {channel && find?.searching && (
          <div className="v2-find">
            <Suspense fallback={null}>
              <SearchBox
                key={JSON.stringify([channel.code, find.seed])}
                channel={channel}
                seed={find.seed}
                focusAsk={find.focusAsk}
                onJump={find.setJump}
                places={placesIn(channel)}
                onOlder={find.setOlder}
                onClose={find.close}
              />
            </Suspense>
          </div>
        )}
        {task && <Steps task={task} />}
        {channel && !railOpen && needsYou > 0 && (
          <button type="button" className={cx("v2-needs-chip", needsOpen && "is-active")} data-needs-opener aria-expanded={needsOpen} onClick={toggleNeeds}>
            <span className="v2-dot is-needs" aria-hidden="true" />
            <span className="num">{t("v2.channel.needs", { count: needsYou })}</span>
          </button>
        )}
        {!sideOpen && <BarButton icon="search" className="is-search" label={t("v2.palette.open")} onClick={() => window.dispatchEvent(new Event(V2_PALETTE))} />}
        {channel && <BarButton icon="gear" label={t("v2.channel.settings")} active={nav.modal?.kind === "channel"} onClick={() => go({ to: "modal", modal: { kind: "channel" } })} />}
        {channel && live && <BarButton icon="panel" label={t("v2.panel")} active={railOpen} controls={RAIL_ID} onClick={toggleRail} />}
      </div>
      {end}
    </header>
  )
}

function RightPanel({ channel, over, close, needsOpen, toggleNeeds }: { channel: Channel; over: boolean; close: () => void; needsOpen: boolean; toggleNeeds: () => void }) {
  const go = useGo()
  const nav = useNav()
  const asks = openAsks(channel).length
  const leave = (then: () => void) => {
    if (over) close()
    then()
  }
  const root = useRef<HTMLElement>(null)
  useDismiss(over, close, root)
  const agents = shownAgents(channel)
  const canStart = useAppCan("kiwi.startAgent")
  const spawnHere = !!channel.youOwn && canStart && (!!bridge() || import.meta.env.DEV)
  const menuHere = spawnHere || wantsLead(channel) || channel.people.some((p) => p.kind === "agent" && !p.left)
  const [tray, setTray] = useState(false)
  return (
    <aside className="v2-rail" id={RAIL_ID} ref={root} aria-label={t("v2.panel")}>
      <div className="v2-rail-list v2-rail-top">
        {asks > 0 && (
          <button
            type="button"
            className={cx("v2-rail-row v2-rail-needs", (needsOpen || nav.tab === "needs") && "is-current")}
            data-needs-opener
            aria-expanded={needsOpen}
            onClick={() => leave(toggleNeeds)}
          >
            <span className="v2-rail-name">{t("v2.state.needs")}</span>
            <span className="v2-rail-count num is-needs">{asks}</span>
          </button>
        )}
        <button type="button" className={cx("v2-rail-row", nav.tab === "specs" && nav.spec === undefined && "is-current")} onClick={() => leave(() => go({ to: "spec", ask: null }))}>
          <span className="v2-rail-name">{t("v2.board")}</span>
        </button>
        <GithubRow channel={channel} onPick={leave} />
      </div>
      <SpecsSection channel={channel} onPick={() => leave(() => {})} />
      <section className="v2-rail-section">
        <div className="v2-rail-head">
          <h2>{t("v2.agents")}</h2>
          <button
            type="button"
            className="v2-rail-act is-icon"
            aria-label={t("v2.route.title")}
            title={t("v2.route.title")}
            onClick={() => leave(() => go({ to: "modal", modal: { kind: "channel", tab: "routing" } }))}
          >
            <Icon name="route" size={12} />
          </button>
          {(channel.youOwn || channel.youTrusted) && (
            <button
              type="button"
              className={cx("v2-rail-act is-icon v2-spawn-toggle", menuHere && tray && "is-active")}
              aria-label={t("shell.sidebar.add.agent")}
              title={t("shell.sidebar.add.agent")}
              {...(menuHere ? { "aria-expanded": tray } : {})}
              onClick={() => (menuHere ? setTray((was) => !was) : leave(() => go({ to: "modal", modal: { kind: "add-agent" } })))}
            >
              <Icon name="plus" size={12} />
            </button>
          )}
        </div>
        <AgentList channel={channel} tray={menuHere && tray} canSpawn={spawnHere} onPick={leave} />
      </section>
      <PeopleSection channel={channel} listed={new Set(agents.map((p) => seatRoot(channel, p.name)))} onPick={leave} />
    </aside>
  )
}

function Steps({ task }: { task: Task }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, close, root)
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
  const open = useOpenToType()
  const cards = projectCards(app.channels, app.home, app.channel)
  const asked = askedTiles(app.channels)
  const listed = cards.length + asked.length
  const now = useNow(listed > 0 ? AGES_TICK_MS : null)
  return (
    <main className="v2-home">
      <div className="v2-index">
        {listed === 0 && (
          <div className="v2-empty">
            <h1 className="v2-empty-title">{t("v2.channels.empty.title")}</h1>
            <p>{t("v2.channels.empty")}</p>
            <button type="button" className="btn is-primary" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
              <Icon name="plus" size={14} />
              <span>{t("v2.new.channel")}</span>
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
        {listed > 0 && (
          <>
            <h1 className="v2-index-title">
              {t("v2.channels")}
              <span className="num">{listed}</span>
            </h1>
            <ol className="v2-index-list" onKeyDown={walkRows(".v2-index-row")}>
              {cards.map((card) => (
                <li key={card.code}>
                  <button type="button" className="v2-index-row" onClick={() => open(card.code)}>
                    <span className="v2-index-name">{card.title}</span>
                    <span className="v2-index-who">{card.coordinator ? t("v2.channel.coordinator", { name: card.coordinator }) : t("v2.channel.no.coordinator")}</span>
                    <span className="v2-index-state num">
                      {card.needsYou > 0 && <span className="is-needs">{t("v2.channel.needs", { count: card.needsYou })}</span>}
                      {card.working > 0 && <span>{t("v2.channel.working", { count: card.working })}</span>}
                    </span>
                    <span className="v2-index-time num">{ago(card.last, now)}</span>
                  </button>
                </li>
              ))}
              {asked.map((tile) => (
                <li key={tile.code}>
                  <button type="button" className="v2-index-row is-asked" onClick={() => go({ to: "channel", code: tile.code })}>
                    <span className="v2-index-name">{tile.title}</span>
                    <span className="v2-index-who">{t("v2.join.home.waiting")}</span>
                    <span className="v2-index-time num">{ago(tile.last, now)}</span>
                  </button>
                </li>
              ))}
            </ol>
            <div className="v2-index-acts">
              <button type="button" className="v2-link-other" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
                <Icon name="plus" size={13} />
                {t("v2.new.channel")}
              </button>
              <button type="button" className="v2-link-other" onClick={() => go({ to: "dialog", dialog: "join" })}>
                {t("v2.join.home")}
              </button>
            </div>
          </>
        )}
        <UnmadeList unmade={app.unmade ?? []} />
        <AsideList aside={app.aside ?? []} />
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

type Mine = (m: Message) => boolean

function useTimes(channel: Channel, mine: Mine, by: (name: string) => boolean): readonly number[] {
  const key = useMemo(() => channel.messages.flatMap((m) => (!m.system && !m.leftOut && by(m.from) && mine(m) ? [m.at] : [])).join(","), [channel.messages, mine, by])
  return useMemo(() => (key ? key.split(",").map(Number) : []), [key])
}

function useSaid(channel: Channel, agent: string, mine: Mine): Said {
  const people = channel.people
  const byAgent = useCallback((name: string) => name === agent, [agent])
  const byPerson = useCallback((name: string) => people.some((p) => p.name === name && p.kind === "human"), [people])
  const posts = useTimes(channel, mine, byAgent)
  const asks = useTimes(channel, mine, byPerson)
  return useMemo(() => ({ posts, asks }), [posts, asks])
}

function useReadDirect(channel: Channel, direct: Where | null) {
  const { markRead } = useActions()
  const seen = useShown()
  const unread = direct?.kind === "dm" ? (channel.directs.find((d) => d.with === direct.with)?.unread ?? 0) : 0
  const code = channel.code
  const due = seen && !channel.loading && unread > 0
  useEffect(() => {
    if (due && direct) markRead(code, direct)
  }, [due, unread, direct, markRead, code])
}

interface AgentChatProps {
  channel: Channel
  jump: Jump | null
  person: Person
  where: Where
  also: Also | null
  keep?: Mine
  deck?: (draft: Draft) => ReactNode
  placeholder: string
}

function AgentChat({ channel, jump, person, where, also, keep, deck, placeholder }: AgentChatProps) {
  const mine = useCallback((m: Message) => shows(where, also, m) && (!keep || keep(m)), [where, also, keep])
  const said = useSaid(channel, person.name, mine)
  return (
    <Canvas>
      <AgentSession key={`${channel.code}:${person.name}`} channel={channel} person={person} name={shown(person)} said={said}>
        <Conversation
          channel={channel}
          jump={jump}
          keep={keep}
          also={also}
          quiet
          flat
          gap={AgentGap}
          deck={(draft) => (
            <>
              {deck?.(draft)}
              <p className="v2-readers">{t("chat.feed.notes.dm.everyone", { name: nickname(channel, person.name) })}</p>
            </>
          )}
          placeholder={placeholder}
        />
      </AgentSession>
    </Canvas>
  )
}

function useSeat(channel: Channel): CoordinatorSeat {
  const seat = coordinatorSeat(channel)
  const [vacant, setVacant] = useState<string | null>(null)
  const next = seat.kind === "empty" ? channel.code : seat.kind === "filled" ? null : vacant
  if (next !== vacant) setVacant(next)
  return seat.kind === "opening" && vacant === channel.code ? { kind: "empty" } : seat
}

export function LeadView({ channel, jump }: { channel: Channel; jump: Jump | null }) {
  const seat = useSeat(channel)
  useFirstAsk(channel, seat.kind === "filled")
  const direct = useMemo(() => leadDirect({ lead: channel.lead, people: channel.people }), [channel.lead, channel.people])
  const seen = direct ? channel.directs.find((d) => d.with === direct.with)?.seen : undefined
  const also = useMemo((): Also | null => (direct ? { has: (m) => sameWhere(m.where, direct), seen: () => seen } : null), [direct, seen])
  useReadDirect(channel, direct)
  if (seat.kind === "empty" && hasChat(channel))
    return (
      <Canvas>
        <Conversation
          channel={channel}
          jump={jump}
          quiet
          flat
          deck={() => (
            <Suspense fallback={null}>
              <StartCard key={channel.code} channel={channel} />
            </Suspense>
          )}
          placeholder={t("chat.conversation.message.place", { place: channel.title })}
        />
      </Canvas>
    )
  if (seat.kind !== "filled")
    return (
      <Canvas>
        <div className="v2-empty">{seat.kind === "opening" ? <Loading /> : <NoCoordinator channel={channel} />}</div>
      </Canvas>
    )
  const name = shown(seat.who)
  return (
    <AgentChat
      channel={channel}
      jump={jump}
      person={seat.who}
      where={GENERAL}
      also={also}
      keep={leadChatKeeps}
      deck={(draft) => (
        <>
          <Detour channel={channel} />
          <Deck channel={channel} draft={draft} />
        </>
      )}
      placeholder={name === t("v2.agents.coordinator") ? t("v2.message.coordinator.plain") : t("v2.message.coordinator", { name })}
    />
  )
}

function PageView({ channel, view }: { channel: Channel; view: View }) {
  const spec = view.kind === "spec" ? channel.specs?.find((s) => s.ask === view.ask) : undefined
  return (
    <main className="v2-canvas v2-page">
      <Suspense fallback={null}>
        {view.kind === "specs" ? (
          <SpecsPage channel={channel} />
        ) : view.kind === "spec" ? (
          spec ? (
            <SpecPage key={`${channel.code}:${spec.born}`} channel={channel} spec={spec} tactile />
          ) : (
            <SpecsPage channel={channel} />
          )
        ) : (
          <Page channel={channel} view={view} />
        )}
      </Suspense>
    </main>
  )
}

function dmAgent(channel: Channel, nav: Pick<Nav, "tab" | "where">): Person | undefined {
  return nav.tab === "chat" ? agentAt(channel, nav.where) : undefined
}

export function OtherAgent({ channel, person, where, jump }: { channel: Channel; person: Person; where: Where; jump: Jump | null }) {
  const people = channel.people
  const seen = channel.directs.find((d) => d.with === person.name)?.asideSeen
  const general = channel.rooms.find((r) => r.id === GENERAL.room)?.seen
  const also = useMemo(() => agentAlso(people, person.name, seen, general), [people, person.name, seen, general])
  return <AgentChat channel={channel} jump={jump} person={person} where={where} also={also} placeholder={t("v2.step.message", { name: shown(person) })} />
}

function PlaceView({ channel, jump }: { channel: Channel; jump: Jump | null }) {
  const nav = useNav()
  const agent = dmAgent(channel, nav)
  if (agent) return <OtherAgent key={nav.visit} channel={channel} person={agent} where={nav.where} jump={jump} />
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

function Palette({ channel, onSearch }: { channel: Channel | null; onSearch: ((query: string) => void) | null }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!mod(e) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k" || document.querySelector("dialog[open]")) return
      e.preventDefault()
      e.stopImmediatePropagation()
      keyRan("jump")
      setOpen((was) => !was)
    }
    const show = (e: Event) => setOpen((was) => (e instanceof CustomEvent && e.detail === PALETTE_TOGGLE ? !was : true))
    window.addEventListener("keydown", key, true)
    window.addEventListener(V2_PALETTE, show)
    return () => {
      window.removeEventListener("keydown", key, true)
      window.removeEventListener(V2_PALETTE, show)
    }
  }, [])
  if (!open) return null
  return (
    <SheetGuard palette close={() => setOpen(false)}>
      <PaletteSheet channel={channel} close={() => setOpen(false)} onSearch={onSearch} />
    </SheetGuard>
  )
}
