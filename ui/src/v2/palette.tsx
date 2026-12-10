import "~/i18n/en/shell-later"

import { type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react"
import { harnessName } from "@kiwi/app/harness.ts"

import { liveOf } from "~/doing"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { Icon } from "~/kit/icons"
import { ago } from "~/kit/time"
import { Title } from "~/kit/title"
import { memberOf, type Channel } from "~/model"
import { useApp, useGo, useOpenToType } from "~/nav"
import { nickname, seatRoot, shown } from "~/names"
import { versionsHere } from "~/palette/versions-here"
import { personGo } from "~/person-go"
import { shownAgents } from "~/v2/agents"
import { projectCards, roomsOf, stateOf, threadsOf, type ThreadState } from "~/v2/parts"
import { earlierOf, humansOf, presenceWord } from "~/v2/people"
import { useTrap } from "~/v2/trap"
import { wordsPlain } from "~/words"

const PALETTE_ROWS = 7

const STATE_WORDS: Record<ThreadState, () => string> = {
  needs: () => t("v2.state.needs"),
  working: () => t("v2.state.working"),
  review: () => t("v2.state.review"),
  todo: () => t("v2.state.todo"),
  done: () => t("v2.state.done"),
}

interface PaletteItem {
  key: string
  group: "threads" | "rooms" | "people" | "projects" | "actions"
  title: ReactNode
  text: string
  note?: string
  dot?: string
  icon?: Parameters<typeof Icon>[0]["name"]
  lead?: ReactNode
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
  const { app, nav } = useApp()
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
  if (channel) {
    for (const room of roomsOf(channel))
      items.push({
        key: `r${room.id}`,
        group: "rooms",
        title: `#${room.name}`,
        text: room.name,
        ...(room.mentions + room.unread > 0 ? { note: `${room.mentions || room.unread}` } : {}),
        run: () => {
          close()
          open(channel.code, { kind: "room", room: room.id })
        },
      })
    const agents = shownAgents(channel)
    const listed = new Set(agents.map((p) => seatRoot(channel, p.name)))
    for (const person of [...humansOf(channel), ...agents]) {
      listed.add(seatRoot(channel, person.name))
      items.push({
        key: `w${person.name}`,
        group: "people",
        title: shown(person),
        text: `${shown(person)} ${person.name}`,
        note: person.you ? t("shell.sidebar.you") : person.kind === "agent" ? (liveOf(person)?.text ?? (person.harness ? harnessName(person.harness) : t("v2.agents.off"))) : presenceWord(person),
        lead: <Avatar person={person} size="sm" />,
        run: () => {
          close()
          go(personGo(channel, person.name))
        },
      })
    }
    for (const direct of earlierOf(channel, listed))
      items.push({
        key: `d${direct.with}`,
        group: "people",
        title: nickname(channel, direct.with),
        text: nickname(channel, direct.with),
        note: t("shell.sidebar.left"),
        lead: <Avatar person={memberOf(channel, direct.with)} size="sm" />,
        run: () => {
          close()
          go({ to: "where", where: { kind: "dm", with: direct.with } })
        },
      })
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
  const versions = channel ? versionsHere(channel, nav) : null
  if (channel && versions)
    items.push({
      key: "versions",
      group: "actions",
      title: versions.here ? t("palette.finder.versions.here") : t("palette.finder.versions.of", { name: versions.name }),
      text: versions.here ? t("palette.finder.versions.here") : t("palette.finder.versions.of", { name: versions.name }),
      icon: "spec",
      run: () => {
        close()
        go({ to: "modal", modal: { kind: "versions", thread: versions.thread, name: versions.name } })
      },
    })
  if (channel && (channel.youOwn || channel.youTrusted))
    items.push({
      key: "add-agent",
      group: "actions",
      title: t("shell.sidebar.add.agent"),
      text: t("shell.sidebar.add.agent"),
      icon: "agent",
      run: () => {
        close()
        go({ to: "modal", modal: { kind: "add-agent" } })
      },
    })
  if (channel && (channel.repos.length || channel.prs?.length || channel.issues?.length))
    items.push({
      key: "github",
      group: "actions",
      title: t("shell.channel.github"),
      text: t("shell.channel.github"),
      icon: "github",
      run: () => {
        close()
        go({ to: "tab", tab: "github" })
      },
    })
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
      title: t("v2.new.channel"),
      text: t("v2.new.channel"),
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
      title: t("v2.channels"),
      text: t("v2.channels"),
      icon: "folder",
      run: () => {
        close()
        go({ to: "home" })
      },
    },
    {
      key: "computers",
      group: "actions",
      title: t("palette.finder.computers"),
      text: t("palette.finder.computers"),
      icon: "gear",
      run: () => {
        close()
        go({ to: "settings", section: "computers" })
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
  rooms: () => t("v2.rooms"),
  people: () => t("v2.palette.people"),
  projects: () => t("v2.channels"),
  actions: () => t("v2.palette.actions"),
}

export function PaletteSheet({ channel, close, onSearch }: { channel: Channel | null; close: () => void; onSearch: ((query: string) => void) | null }) {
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
  if (q && channel && onSearch)
    shownItems.push({
      key: "search",
      group: "actions",
      title: t("v2.palette.search.messages", { query: q }),
      text: q,
      icon: "search",
      run: () => {
        close()
        onSearch(q)
      },
    })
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
                    <span className="v2-palette-slot">{item.lead ?? (item.icon ? <Icon name={item.icon} size={14} /> : <span className={cx("v2-dot", item.dot && `is-${item.dot}`)} />)}</span>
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
