import "~/i18n/en/v2"
import "~/styles/v2.css"

import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject, Suspense, useEffect, useMemo, useRef, useState } from "react"

import { Conversation } from "~/chat/conversation"
import { later } from "~/kit/later"
import { cx } from "~/kit/bits"
import { Boundary } from "~/kit/boundary"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import type { Channel, Task } from "~/model"
import { useApp, useGo, useNav, useOpenToType } from "~/nav"
import { Shown, shown } from "~/names"
import { wordsPlain } from "~/words"
import { t } from "~/i18n/i18n"
import { AgentsMenu, agentsOf } from "~/v2/agents"
import { NoCoordinator } from "~/v2/new-project"
import { coordinatorOf, mainChatKeeps, projectCards, stateOf, threadsOf, type ProjectCard, type ThreadState } from "~/v2/parts"

const SettingsSheet = later(() => import("~/v2/settings").then((m) => m.SettingsSheet))
const NewProjectSheet = later(() => import("~/v2/new-project").then((m) => m.NewProjectSheet))

const GENERAL = { kind: "room", room: "general" } as const
const CLOSE_AFTER_MS = 160
const PALETTE_EVENT = "kiwi:v2:palette"
const PALETTE_ROWS = 7

const STATE_WORDS: Record<ThreadState, () => string> = {
  needs: () => t("v2.state.needs"),
  working: () => t("v2.state.working"),
  review: () => t("v2.state.review"),
  todo: () => t("v2.state.todo"),
  done: () => t("v2.state.done"),
}

export function V2Shell() {
  const { app, nav } = useApp()
  const channel = app.channel
  const thread = channel && nav.where.kind === "task" ? channel.tasks.find((k) => k.id === (nav.where as { task: number }).task) : undefined
  return (
    <div className="v2">
      <Boundary resetKey={`${channel?.code ?? "home"}\n${thread?.id ?? ""}`}>
        {!channel ? <Home /> : thread ? <ThreadView channel={channel} task={thread} /> : <ProjectView channel={channel} />}
      </Boundary>
      <TopLeft channel={channel} task={thread} />
      {channel && <TopRight channel={channel} task={thread} />}
      <BottomLeft />
      <Palette channel={channel ?? null} />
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
    </div>
  )
}

function useHoverOpen() {
  const [open, setOpen] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const enter = () => {
    window.clearTimeout(timer.current)
    setOpen(true)
  }
  const leave = () => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setOpen(false), CLOSE_AFTER_MS)
  }
  return { open, setOpen, enter, leave }
}

function useDismiss(open: boolean, close: () => void, root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
    }
    const down = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) close()
    }
    window.addEventListener("keydown", key)
    window.addEventListener("pointerdown", down)
    return () => {
      window.removeEventListener("keydown", key)
      window.removeEventListener("pointerdown", down)
    }
  }, [open, close, root])
}

function ChromeButton({ icon, label, active, onClick }: { icon: Parameters<typeof Icon>[0]["name"]; label: string; active?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={cx("v2-glyph-btn", active && "is-active")} aria-label={label} title={label} aria-pressed={active} onClick={onClick}>
      <Icon name={icon} size={17} />
    </button>
  )
}

function TopLeft({ channel, task }: { channel: Channel | null | undefined; task: Task | undefined }) {
  const go = useGo()
  const open = useOpenToType()
  return (
    <div className="v2-top-left">
      <div className="v2-pill">
        <ChromeButton icon="plus" label={t("v2.new.project")} onClick={() => go({ to: "dialog", dialog: "new-channel" })} />
      </div>
      <ProjectPicker current={channel ?? null} />
      {channel && task && (
        <div className="v2-pill">
          <ChromeButton icon="back" label={t("v2.back", { name: channel.title })} onClick={() => open(channel.code, GENERAL)} />
          <span className="v2-pill-label v2-pill-title">
            <Shown value={task.title} />
          </span>
        </div>
      )}
    </div>
  )
}

function ProjectPicker({ current }: { current: Channel | null }) {
  const { app } = useApp()
  const go = useGo()
  const { open, setOpen, enter, leave } = useHoverOpen()
  const cards = projectCards(app.channels, app.home)
  const others = cards.filter((c) => c.code !== current?.code)
  const name = current?.title ?? t("v2.projects")
  const pick = (card: ProjectCard) => {
    setOpen(false)
    go({ to: "channel", code: card.code })
  }
  return (
    <div className={cx("v2-pill", "v2-picker", open && "is-open")} onMouseEnter={enter} onMouseLeave={leave}>
      <button type="button" className="v2-picker-head" aria-expanded={open} title={t("v2.switch")} onClick={() => setOpen(!open)}>
        {name}
      </button>
      {open && (
        <div className="v2-picker-body">
          <hr className="v2-divider" />
          {current && (
            <button
              type="button"
              className="v2-menu-row"
              onClick={() => {
                setOpen(false)
                go({ to: "home" })
              }}
            >
              <span className="v2-indicator" />
              <span className="v2-grow">{t("v2.projects")}</span>
            </button>
          )}
          {others.map((card) => (
            <button key={card.code} type="button" className="v2-menu-row" onClick={() => pick(card)}>
              <span className={cx("v2-indicator", card.needsYou > 0 && "is-needs")} />
              <span className="v2-grow">{card.title}</span>
              {card.needsYou > 0 && <span className="v2-menu-count num">{card.needsYou}</span>}
            </button>
          ))}
          <hr className="v2-divider" />
          <button
            type="button"
            className="v2-menu-row is-filled"
            onClick={() => {
              setOpen(false)
              go({ to: "dialog", dialog: "new-channel" })
            }}
          >
            <Icon name="plus" size={11} />
            <span className="v2-grow">{t("v2.new.project")}</span>
          </button>
        </div>
      )}
    </div>
  )
}

function BottomLeft() {
  const go = useGo()
  const nav = useNav()
  const on = nav.page === "settings"
  return (
    <div className="v2-bottom-left">
      <div className="v2-pill">
        <ChromeButton icon="gear" label={t("v2.settings")} active={on} onClick={() => go(on ? { to: "back" } : { to: "settings" })} />
      </div>
    </div>
  )
}

function TopRight({ channel, task }: { channel: Channel; task: Task | undefined }) {
  const [menu, setMenu] = useState<"threads" | "agents" | null>(null)
  const open = menu === "threads"
  const root = useRef<HTMLDivElement>(null)
  useDismiss(menu !== null, () => setMenu(null), root)
  const agents = agentsOf(channel)
  const working = agents.filter((p) => p.presence === "online" && p.activity).length
  const { open: list } = threadsOf(channel)
  const needs = list.filter((k) => stateOf(k) === "needs").length
  return (
    <div className="v2-top-right" ref={root}>
      {task && <Steps task={task} />}
      <div className="v2-pill">
        <button type="button" className={cx("v2-glyph-btn", "is-wide", open && "is-active")} aria-expanded={open} title={t("v2.threads")} onClick={() => setMenu(open ? null : "threads")}>
          <Icon name="thread" size={17} />
          <span className="v2-pill-label num">{list.length}</span>
          {needs > 0 && <span className="v2-indicator is-needs" title={t("v2.project.needs", { count: needs })} />}
        </button>
        <span className="v2-bar-divider" />
        <button
          type="button"
          className={cx("v2-glyph-btn", "is-wide", menu === "agents" && "is-active")}
          aria-expanded={menu === "agents"}
          title={t("v2.agents.open")}
          onClick={() => setMenu(menu === "agents" ? null : "agents")}
        >
          <Icon name="agent" size={17} />
          {agents.length > 0 && <span className="v2-pill-label num">{agents.length}</span>}
          {working > 0 && <span className="v2-indicator is-working" />}
        </button>
        <span className="v2-bar-divider" />
        <ChromeButton icon="search" label={t("v2.palette.open")} onClick={() => window.dispatchEvent(new Event(PALETTE_EVENT))} />
      </div>
      {open && <ThreadMenu channel={channel} here={task?.id} onPick={() => setMenu(null)} />}
      {menu === "agents" && <AgentsMenu channel={channel} />}
    </div>
  )
}

function ThreadMenu({ channel, here, onPick }: { channel: Channel; here: number | undefined; onPick: () => void }) {
  const open = useOpenToType()
  const [showDone, setShowDone] = useState(false)
  const { open: live, done } = threadsOf(channel)
  const rows = showDone ? [...live, ...done] : live
  return (
    <div className="v2-popup v2-thread-menu">
      {rows.length === 0 && <p className="v2-menu-note">{t("v2.threads.none")}</p>}
      <div className="v2-menu-scroll">
        {rows.map((task) => {
          const state = stateOf(task)
          return (
            <button
              key={task.id}
              type="button"
              className={cx("v2-menu-row", "is-tall", here === task.id && "is-current")}
              onClick={() => {
                onPick()
                open(channel.code, { kind: "task", task: task.id })
              }}
            >
              <span className={cx("v2-indicator", `is-${state}`)} />
              <span className="v2-menu-text">
                <span className="v2-menu-title">
                  <Shown value={task.title} />
                </span>
                <span className="v2-menu-desc">{[STATE_WORDS[state](), task.owner].filter(Boolean).join(" · ")}</span>
              </span>
            </button>
          )
        })}
      </div>
      {done.length > 0 && (
        <>
          <hr className="v2-divider" />
          <button type="button" className="v2-menu-row is-filled" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
            <span className="v2-grow">{t("v2.threads.done", { count: done.length })}</span>
            <Icon name={showDone ? "down" : "chevron"} size={11} />
          </button>
        </>
      )}
    </div>
  )
}

function Steps({ task }: { task: Task }) {
  const { open, enter, leave, setOpen } = useHoverOpen()
  const steps = task.steps ?? []
  if (!steps.length) return null
  const finished = steps.filter((s) => s.state === "done").length
  return (
    <div className={cx("v2-pill", "v2-picker", "is-right", open && "is-open")} onMouseEnter={enter} onMouseLeave={leave}>
      <button type="button" className="v2-picker-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="v2-ring" style={{ "--done": `${(finished / steps.length) * 360}deg` } as CSSProperties} />
        <span>{t("v2.thread.steps", { done: finished, count: steps.length })}</span>
      </button>
      {open && (
        <div className="v2-picker-body">
          <hr className="v2-divider" />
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
    <main className="v2-canvas v2-home">
      <div className="v2-board">
        {cards.length === 0 && (
          <div className="v2-empty">
            <p>{t("v2.projects.empty")}</p>
            <div className="v2-pill">
              <button type="button" className="v2-glyph-btn is-wide" onClick={() => go({ to: "dialog", dialog: "new-channel" })}>
                <Icon name="plus" size={17} />
                <span className="v2-pill-label">{t("v2.new.project")}</span>
              </button>
            </div>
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
                <span className="v2-tag is-needs">
                  <span className="v2-indicator is-needs" />
                  {t("v2.project.needs", { count: card.needsYou })}
                </span>
              )}
              {card.working > 0 && (
                <span className="v2-tag">
                  <span className="v2-indicator is-working" />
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

function ProjectView({ channel }: { channel: Channel }) {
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
      <Conversation channel={channel} jump={null} keep={keep} placeholder={name === t("v2.agents.coordinator") ? t("v2.message.coordinator.plain") : t("v2.message.coordinator", { name })} />
    </Canvas>
  )
}

function ThreadView({ channel, task }: { channel: Channel; task: Task }) {
  const nav = useNav()
  const owner = task.owner ? channel.people.find((p) => p.name === task.owner) : undefined
  return (
    <Canvas>
      <Conversation key={`${nav.visit}`} channel={channel} jump={null} placeholder={owner ? t("v2.message.agent", { name: shown(owner) }) : undefined} />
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
        title: <Shown value={task.title} />,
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
    window.addEventListener(PALETTE_EVENT, show)
    return () => {
      window.removeEventListener("keydown", key, true)
      window.removeEventListener(PALETTE_EVENT, show)
    }
  }, [])
  if (!open) return null
  return <PaletteSheet channel={channel} close={() => setOpen(false)} />
}

function PaletteSheet({ channel, close }: { channel: Channel | null; close: () => void }) {
  const [query, setQuery] = useState("")
  const [pick, setPick] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const all = usePaletteItems(channel, close)
  const q = query.trim()
  const shown = q
    ? all
        .map((item, i) => ({ item, i, score: fuzzy(`${item.text} ${item.note ?? ""}`, q) }))
        .filter((x): x is { item: PaletteItem; i: number; score: number } => x.score !== null)
        .sort((a, b) => (a.item.group === b.item.group ? b.score - a.score || a.i - b.i : a.i - b.i))
        .map((x) => x.item)
    : all
  const at = shown.length ? Math.min(Math.max(pick, 0), shown.length - 1) : 0
  useEffect(() => {
    list.current?.querySelector(`[data-row="${at}"]`)?.scrollIntoView({ block: "nearest" })
  }, [at])
  const keys = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setPick(at + 1 >= shown.length ? 0 : at + 1)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setPick(at - 1 < 0 ? shown.length - 1 : at - 1)
    } else if (e.key === "Enter") {
      e.preventDefault()
      shown[at]?.run()
    } else if (e.key === "Escape") {
      e.preventDefault()
      close()
    }
  }
  return (
    <div className="v2-scrim" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="v2-palette" role="dialog" aria-label={t("v2.palette.open")}>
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
        <div className="v2-palette-line" />
        {shown.length === 0 ? (
          <p className="v2-palette-none">{t("v2.palette.none")}</p>
        ) : (
          <div className="v2-palette-list" ref={list} role="listbox" style={{ "--rows": Math.min(shown.length, PALETTE_ROWS) } as CSSProperties}>
            {shown.map((item, i) => {
              const head = i === 0 || shown[i - 1]?.group !== item.group ? GROUP_WORDS[item.group]() : null
              return (
                <div key={item.key} className="v2-palette-block">
                  {head && <p className="v2-palette-head">{head}</p>}
                  <button type="button" role="option" aria-selected={i === at} data-row={i} className={cx("v2-palette-row", i === at && "is-on")} onMouseMove={() => setPick(i)} onClick={item.run}>
                    <span className="v2-palette-slot">{item.icon ? <Icon name={item.icon} size={14} /> : <span className={cx("v2-indicator", item.dot && `is-${item.dot}`)} />}</span>
                    <span className="v2-grow">{item.title}</span>
                    {item.note && <span className="v2-palette-note">{item.note}</span>}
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
