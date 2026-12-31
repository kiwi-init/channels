import "~/i18n/en/v2"
import "~/i18n/en/shell-view"
import "~/styles/v2-rail-icons.css"

import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react"
import { createPortal } from "react-dom"
import type { AgentDoing } from "@kiwi/core/agent-session.ts"

import { stateIn, tickOf } from "~/agent-state"
import { t } from "~/i18n/i18n"
import { Avatar, cx } from "~/kit/bits"
import { HarnessLogo } from "~/kit/harness-logo"
import { Icon } from "~/kit/icons"
import { showMenu } from "~/kit/menu-open"
import { useElapsedNow } from "~/kit/time"
import { useDoingNow } from "~/live/doing-now"
import type { Channel, Person } from "~/model"
import { sameWhere, useAct, useGo, useNav, useGoToType } from "~/nav"
import { seatRoot, shown } from "~/names"
import { openAsks } from "~/needs/open"
import { personGo } from "~/person-go"
import { shownAgents } from "~/v2/agents"
import { agentGo } from "~/v2/lead-place"
import { lineOf, tally } from "~/v2/lead-state"
import { busySince, nowLine } from "~/v2/now-line"
import { specGroupsOf } from "~/v2/parts"
import { githubOf, humansOf, presenceWord, showsPeople } from "~/v2/people"

const WAIT_MS = 300
const EDGE = 8

type Mark = "working" | "trouble" | "off"

function useTip(target: RefObject<HTMLElement | null>) {
  const [box, setBox] = useState<DOMRect | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const show = () => setBox(target.current?.getBoundingClientRect() ?? null)
  const hide = () => {
    clearTimeout(timer.current)
    setBox(null)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const open = !!box
  useEffect(() => {
    if (!open) return
    const follow = () => setBox(target.current?.getBoundingClientRect() ?? null)
    const shut = () => setBox(null)
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") shut()
    }
    addEventListener("scroll", follow, true)
    addEventListener("resize", shut)
    addEventListener("blur", shut)
    addEventListener("keydown", key)
    return () => {
      removeEventListener("scroll", follow, true)
      removeEventListener("resize", shut)
      removeEventListener("blur", shut)
      removeEventListener("keydown", key)
    }
  }, [open, target])
  return {
    box,
    on: {
      onPointerEnter: (e: { pointerType: string }) => {
        if (e.pointerType !== "mouse") return
        clearTimeout(timer.current)
        timer.current = setTimeout(show, WAIT_MS)
      },
      onPointerLeave: hide,
      onPointerDown: hide,
      onFocus: (e: { currentTarget: HTMLElement }) => {
        if (e.currentTarget.matches(":focus-visible")) show()
      },
      onBlur: hide,
    },
  }
}

function RailIcon({
  name,
  line,
  time,
  current,
  count = 0,
  asks = true,
  mark,
  opens,
  onClick,
  onContextMenu,
  children,
}: {
  name: string
  line?: string | undefined
  time?: string | undefined
  current?: boolean
  count?: number
  asks?: boolean
  mark?: Mark | undefined
  opens?: boolean
  onClick: () => void
  onContextMenu?: (e: MouseEvent) => void
  children: ReactNode
}) {
  const root = useRef<HTMLButtonElement>(null)
  const tip = useTip(root)
  return (
    <button
      ref={root}
      type="button"
      className={cx("v2-icon", current && "is-current")}
      aria-label={line ? `${name}, ${line}` : name}
      {...(opens === undefined ? { "aria-current": current ? "page" : undefined } : { "aria-expanded": opens, "data-needs-opener": true })}
      {...tip.on}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <span className={cx("v2-icon-face", mark === "off" && "is-off")}>{children}</span>
      {count > 0 && mark !== "trouble" && (
        <span className={cx("v2-icon-count num", asks && "is-asking")} aria-hidden="true">
          {count > 99 ? "99+" : count}
        </span>
      )}
      {mark && (mark === "trouble" || count === 0) && (
        <span className={cx("v2-icon-mark", `is-${mark}`)} aria-hidden="true">
          {mark === "trouble" ? "!" : null}
        </span>
      )}
      {tip.box &&
        createPortal(
          <span className="v2-popover v2-peek v2-icon-tip" aria-hidden="true" style={{ right: innerWidth - tip.box.left + EDGE, top: tip.box.top + tip.box.height / 2 }}>
            <span className="v2-icon-tip-name">{name}</span>
            {line && (
              <span>
                {line}
                {time && <span className="num"> · {time}</span>}
              </span>
            )}
          </span>,
          document.body
        )}
    </button>
  )
}

const unreadLine = (unread: number): string | undefined => (unread > 0 ? t("v2.side.unread", { count: unread }) : undefined)
const said = (...parts: (string | undefined | false)[]): string => parts.filter(Boolean).join(", ")

const AGE_TICK_MS = 30_000

function AgentIcon({ channel, person, doing }: { channel: Channel; person: Person; doing?: AgentDoing | undefined }) {
  const go = useGo()
  const goToType = useGoToType()
  const nav = useNav()
  const { actions } = useAct()
  const state = stateIn(channel, person)
  const busy = doing ? doing.working : state.kind === "working"
  const now = useElapsedNow(busySince(person, doing), busy, tickOf(person) ?? AGE_TICK_MS)
  const at = nowLine(state, person, doing, now)
  const off = state.kind === "ended" || person.presence === "offline"
  const target = agentGo(channel, person.name)
  const where = target.to === "where" ? target.where : null
  const direct = { kind: "dm", with: seatRoot(channel, person.name) } as const
  const unread = channel.directs.find((d) => d.with === direct.with)?.unread ?? 0
  return (
    <RailIcon
      name={shown(person)}
      line={said(at.text, at.trouble && lineOf(state).why, unreadLine(unread))}
      time={at.busy && at.at ? tally(now - at.at) : undefined}
      current={!!where && nav.tab === "chat" && sameWhere(nav.where, where)}
      count={unread}
      mark={at.trouble ? "trouble" : off ? "off" : at.busy ? "working" : undefined}
      onClick={() => goToType(channel.code, target)}
      onContextMenu={(e) =>
        showMenu(e, shown(person), (x) => [unread > 0 ? [{ label: t("shell.sidebar.mark.read"), run: () => actions.markRead(channel.code, direct) }] : [], x.personItems({ channel, go }, person)])
      }
    >
      <HarnessLogo harness={person.harness} size={16} />
    </RailIcon>
  )
}

function PersonIcon({ channel, person }: { channel: Channel; person: Person }) {
  const go = useGo()
  const goToType = useGoToType()
  const nav = useNav()
  const { actions } = useAct()
  const target = personGo(channel, person.name)
  const where = target.to === "where" ? target.where : null
  const unread = where?.kind === "dm" ? (channel.directs.find((d) => d.with === where.with)?.unread ?? 0) : 0
  return (
    <RailIcon
      name={shown(person)}
      line={said(person.you ? t("shell.sidebar.you") : presenceWord(person), unreadLine(unread))}
      current={!!where && nav.tab === "chat" && sameWhere(nav.where, where)}
      count={unread}
      onClick={() => goToType(channel.code, target)}
      onContextMenu={(e) =>
        showMenu(e, shown(person), (x) => [
          unread > 0 && where ? [{ label: t("shell.sidebar.mark.read"), run: () => actions.markRead(channel.code, where) }] : [],
          x.personItems({ channel, go }, person),
        ])
      }
    >
      <Avatar person={person} size="sm" pip />
    </RailIcon>
  )
}

export function RailIcons({ id, channel, needsOpen, toggleNeeds }: { id: string; channel: Channel; needsOpen: boolean; toggleNeeds: () => void }) {
  const go = useGo()
  const nav = useNav()
  const doing = useDoingNow(channel.code)
  const asks = openAsks(channel).length
  const specs = specGroupsOf(channel)
  const open = specs.needs.length + specs.working.length + specs.next.length
  const github = githubOf(channel)
  const agents = shownAgents(channel)
  const humans = showsPeople(channel) ? humansOf(channel) : []
  const board = () => go({ to: "spec", ask: null })
  return (
    <aside className="v2-rail v2-icons" id={id} aria-label={t("v2.panel")}>
      <div className="v2-icons-group">
        {asks > 0 && (
          <RailIcon name={t("v2.state.needs")} line={String(asks)} current={needsOpen || nav.tab === "needs"} count={asks} opens={needsOpen} onClick={toggleNeeds}>
            <Icon name="needs" size={16} />
          </RailIcon>
        )}
        <RailIcon name={t("v2.board")} current={nav.tab === "specs" && nav.spec === undefined} onClick={board}>
          <Icon name="tray" size={16} />
        </RailIcon>
        {github && (
          <RailIcon
            name={t("shell.channel.github")}
            line={said(github.prs > 0 && String(github.prs), github.line)}
            current={nav.tab === "github"}
            count={github.prs}
            asks={github.red}
            onClick={() => go({ to: "tab", tab: "github" })}
          >
            <Icon name="github" size={16} />
          </RailIcon>
        )}
        {(open > 0 || specs.resolved.length > 0) && (
          <RailIcon
            name={t("v2.specs")}
            line={said(t("v2.icons.open", { count: open }), specs.needs.length > 0 && t("v2.icons.waiting", { count: specs.needs.length }))}
            current={nav.tab === "specs" && nav.spec !== undefined}
            count={open}
            asks={specs.needs.length > 0}
            onClick={board}
          >
            <Icon name="spec" size={16} />
          </RailIcon>
        )}
      </div>
      {agents.length > 0 && (
        <div className="v2-icons-group" role="group" aria-label={t("v2.agents")}>
          {agents.map((p) => (
            <AgentIcon key={p.name} channel={channel} person={p} doing={doing?.get(p.name)} />
          ))}
        </div>
      )}
      {humans.length > 0 && (
        <div className="v2-icons-group" role="group" aria-label={t("shell.sidebar.people")}>
          {humans.map((p) => (
            <PersonIcon key={p.name} channel={channel} person={p} />
          ))}
        </div>
      )}
    </aside>
  )
}
